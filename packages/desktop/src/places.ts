import {
  type AccessLost,
  type CachedFontFace,
  type CodeAnswer,
  type EnvironmentMark,
  environmentName,
  type GivenCode,
  MAX_SERVERS,
  type PlaceAway,
  type PlaceConnection,
  type PlacesReport,
  type RemotePlace,
  type ServerEntry,
  type SignedInAs,
} from "@opendesign/core";
import {
  type createInvitationClient,
  createRemoteClient,
  type lookAtServer,
  remoteAddress,
  type RemoteAddress,
} from "@opendesign/server";
import type { Credentials } from "./credentials.ts";
import { createInvitations } from "./invitations.ts";
import { NO_ANSWER, type PageRequests, PAUSED } from "./page-requests.ts";
import type { PlaceAgents } from "./place-agents.ts";
import type { PlacesStore } from "./places-store.ts";
import type { RemoteLink, RemoteLinkOptions } from "./remote-link.ts";
import type { ServerLink, ServerLinkOptions } from "./server-link.ts";
import { createPlaceLists, type PlaceLists } from "./place-lists.ts";
import { CANNOT_WRITE, createServers, type Servers } from "./servers.ts";
import type { PlaceTabs, TabPlace } from "./tabs.ts";

/** What the link of a place says, for as long as the window has the place. */
export type LinkEvents = Pick<
  ServerLinkOptions,
  "onReached" | "onChanged" | "onFailed" | "report" | "withdraw"
>;

/**
 * How a place is: the one thing to say of it, whatever shows (#108). `connecting`: its server has not
 * answered yet, or its connection ended just now. `paused` is no outage: nothing is asked of its server.
 * `failed`: there will be no server, for good.
 */
export type PlaceState =
  | { is: "connecting" }
  | { is: "there" }
  | ({ is: "away" } & PlaceAway)
  /** The person has its server asked no more by itself, since `since` (ISO 8601). */
  | { is: "paused"; since: string }
  | { is: "asks"; message: string | null; busy: boolean; why?: AccessLost }
  | { is: "failed"; message: string };

/**
 * Where designs are: this machine, or one project of a server elsewhere. The window has several at once,
 * each with its own link and its own way to ask it anything. A tab has one for as long as it is open, and
 * all that is done in it goes through that one: nothing here gives the place that "shows now", so an
 * answer that comes late, or a slow server, is never taken for another's.
 */
export type Place = TabPlace & {
  /** Names it while the app runs, and is never another's. */
  readonly id: number;
  /** `null`: this machine, or an address that is no project's (`link.remote`). */
  readonly at: RemotePlace | null;
  /** The project, by its name there, once known. */
  readonly name: string | null;
  readonly link: ServerLink;
  readonly state: PlaceState;
  /** The same, for the notice of its designs. */
  readonly connection: PlaceConnection;
  /** Who is signed in there. */
  readonly account: SignedInAs | null;
  /** The window left it for good. */
  readonly isLeft: boolean;
  /** Said on each of its pages while it lasts. */
  notice: string | null;
  /** The downloaded fonts of its server. */
  fonts: CachedFontFace[];
} & Equipment;

/** What the window makes for a place, with it. */
export type Equipment = {
  readonly requests: PageRequests;
  readonly tabs: PlaceTabs;
  readonly agents: PlaceAgents;
};

type Told = {
  [K in keyof LinkEvents]: (place: Place, ...args: Parameters<LinkEvents[K]>) => void;
} & {
  /** What came of what the person did there, or of one of its tabs: they are told wherever they are. */
  tell(place: Place, message: string): void;
};

export type PlacesOptions = {
  store: PlacesStore;
  credentials: Credentials;
  look: typeof lookAtServer;
  invitation: typeof createInvitationClient;
  /** Tests give another. */
  connect?: typeof createRemoteClient;
  /**
   * What Home lists first: a project of a server elsewhere, or why the one asked for is none; `null`
   * for this machine.
   */
  first: RemoteAddress | string | null;
  /** The link of this machine: there is one, from the start to the end. */
  local(place: Place, events: LinkEvents): ServerLink;
  remote(options: RemoteLinkOptions): RemoteLink;
  /** Called once for each place, before its link says anything. */
  equip(place: Place): Equipment;
  /** Of a place the window still has. */
  events: Told;
  /** Saves and closes the tabs of these places, which are left for good. False: they all stay. */
  leave(places: readonly Place[]): Promise<boolean>;
  /** Tells the person of a server they just acted on, on what shows. */
  say(message: string): void;
  /** Home lists another place. */
  onHome(place: Place): void;
  /** `report` gives another one, or the state of a place is another. */
  onChange(): void;
  /** `lists` have something else for Home. */
  onLists(): void;
};

/** The places the window has, the one Home lists, and the servers the person may go to. */
export type Places = {
  /** This machine. Its server starts with the window and ends with it, whatever shows. */
  readonly local: Place;
  /** The one whose designs Home lists. */
  readonly home: Place;
  /** Every one there is, this machine first. */
  all(): readonly Place[];
  /** `undefined`: it was left. */
  byId(id: number): Place | undefined;
  readonly servers: Servers;
  /** What each of the places of the person last listed. */
  readonly lists: PlaceLists;
  report(): PlacesReport;
  /** Starts this machine's server, and looks for that of Home. */
  start(): Promise<void>;
  /** Home lists `at`, `null` for this machine. Nothing closes. False: it does already, or cannot. */
  goTo(at: RemotePlace | null): boolean;
  /**
   * Opens a design of `at`, which Home need not list. What stands in the way, a server that does not answer
   * or asks who they are, shows in Home, which then lists it.
   */
  openDesign(at: RemotePlace | null, path: string): void;
  /** Names an environment and pins it, on this device: a server, or this machine with `null`. */
  mark(origin: string | null, mark: EnvironmentMark): void;
  /** Lets go of the places with no tab that Home does not list: each costs its connections. */
  sweep(): void;
  /** Looks at a server now, for its places too. Ends a `pause`. */
  tryNow(origin: string): Promise<void>;
  /**
   * Has a server that has a problem asked no more, until `tryNow`, a sign-in there, or a project of it is
   * opened. Its tabs stay, and so do the other servers, this machine and all that agents do. It is of this
   * run of the app: a start asks each server again.
   */
  pause(origin: string): void;
  /** The machine slept, or has another network: each server elsewhere is looked at again, but those paused. */
  wake(): void;
  /** The machine is about to sleep. */
  sleep(): void;
  /** Signs in for the place `id`, if it asks, with a code or a token. */
  signIn(id: number, typed: string): void;
  /** Says what a one-time code is for, or with `use`, signs in with it and keeps its server. */
  code(given: GivenCode, use: boolean): Promise<CodeAnswer>;
  /** Closes what is open of a server, and forgets who the person is there. */
  signOut(origin: string): Promise<void>;
  /** The same, and forgets the server. */
  remove(origin: string): Promise<void>;
};

/** A place, with what only this file does with it. */
type Kept = {
  place: Place;
  remote: RemoteLink | null;
  /** Its server is asked no more: a design still on its way from there is not opened later either. */
  pause(): void;
  /** Nothing of it is heard any more, and nothing runs on for it. */
  letGo(): void;
};

export function createPlaces(options: PlacesOptions): Places {
  const { store, credentials, events, onChange } = options;
  let lastId = 0;
  let all: Kept[] = [];
  /** The servers whose places are being left: Home goes to none of them meanwhile. */
  const leaving = new Set<string>();

  const keptOn = (origin: string) => all.filter(({ place }) => place.at?.origin === origin);
  const tryPlaces = (origin: string) => {
    for (const { remote } of keptOn(origin)) remote?.tryNow();
  };
  const placeAt = (at: RemotePlace | null) =>
    at === null ? local : keptOn(at.origin).find(({ place }) => place.at?.project === at.project);
  const { connect = createRemoteClient } = options;
  const lists = createPlaceLists({
    servers: () => store.servers,
    token: (origin) => credentials.of(origin).read,
    placeAt: (at) => placeAt(at)?.place,
    isPaused: (origin) => pausedSince(origin) !== null,
    connect: ({ origin, project }, token) => connect(remoteAddress(origin, project), token),
    onRefused: (origin) => void servers.tryNow(origin),
    onChange: options.onLists,
  });
  const servers = createServers({
    store,
    credentials,
    look: options.look,
    onAccount(origin, account) {
      if (account === null) lists.forget(origin);
      else lists.signedIn(origin, account);
    },
    onChange() {
      lists.again();
      onChange();
    },
    onBack: tryPlaces,
  });
  const pausedSince = (origin: string | undefined) =>
    servers.list().find((server) => server.origin === origin)?.link.paused ?? null;
  /** Those made to open a design that Home does not list, until they are reached. */
  const opening = new Set<Kept>();
  /** The person waits for it: what it has to say needs a page. */
  function showInHome(place: Place): void {
    for (const kept of opening) if (kept.place === place && opening.delete(kept)) goTo(place.at);
  }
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
      // They may be waiting for just that.
      tryPlaces(origin);
    },
  });
  /** Something is about to be kept: whether the system can is worth asking it. */
  let keeping = false;

  function make(where: RemoteAddress | string | null): Kept {
    const at =
      where === null || typeof where === "string"
        ? null
        : { origin: where.origin, project: where.project };
    const id = ++lastId;
    let state: PlaceState = { is: "connecting" };
    let account: SignedInAs | null = null;
    let serves: string | null = null;
    let isLeft = false;
    let gear: Equipment;
    /** The designs asked for before its server answered. */
    let waiting: ((message: string | null) => void)[] = [];
    /** Lets them go on, or says why not. */
    const answered = (message: string | null) => {
      for (const go of waiting) go(message);
      waiting = [];
    };
    /**
     * A design asked for opens as its server answers, or not at all: after an outage, it would come over
     * what the person does then.
     */
    async function open(path: string) {
      const { is } = place.state;
      let message = isLeft ? LEFT : null;
      if (is === "paused") message = PAUSED;
      else if (state.is === "away") message = NO_ANSWER;
      else if (message === null && (is === "connecting" || is === "asks")) {
        message = await new Promise<string | null>((resolve) => void waiting.push(resolve));
      }
      if (message !== null) return { ok: false as const, reason: "failed" as const, message };
      return gear.requests.act("open", { path });
    }
    /** Its link says it for as long as the window has the place. */
    const heard =
      <A extends unknown[]>(hear: (...args: A) => void) =>
      (...args: A) => {
        if (!isLeft) hear(...args);
      };
    const told: LinkEvents = {
      onReached: heard((reached, again) => {
        state = { is: "there" };
        answered(null);
        serves = reached.serves;
        for (const kept of opening) if (kept.place === place) opening.delete(kept);
        events.onReached(place, reached, again);
      }),
      onChanged: heard((list) => events.onChanged(place, list)),
      onFailed: heard((message) => {
        state = { is: "failed", message };
        answered(null);
        events.onFailed(place, message);
      }),
      report: heard((message) => events.report(place, message)),
      withdraw: heard((message) => events.withdraw(place, message)),
    };
    const place: Place = {
      id,
      at,
      get name() {
        const { projects = [] } = store.servers.find(({ origin }) => origin === at?.origin) ?? {};
        return projects.find((project) => project.id === at?.project)?.name ?? serves;
      },
      get link() {
        return link;
      },
      get state() {
        if (link.now !== null || state.is === "asks") return state;
        const paused = pausedSince(at?.origin);
        if (paused !== null) return { is: "paused" as const, since: paused };
        return state.is === "there" ? { is: "connecting" as const } : state;
      },
      get connection() {
        const { is } = place.state;
        return {
          server: at === null ? null : environmentName(store.servers, at.origin),
          is: is === "connecting" ? "away" : is,
          away: awayFrom(state),
          trying: remote?.trying ?? is === "connecting",
        };
      },
      get account() {
        return account;
      },
      get isLeft() {
        return isLeft;
      },
      notice: null,
      fonts: [],
      get requests() {
        return gear.requests;
      },
      get tabs() {
        return gear.tabs;
      },
      get agents() {
        return gear.agents;
      },
      open,
      create: () => gear.requests.act("new", {}),
      leave: (document, discard) => gear.requests.leave(document, discard),
      quit: (discard) => link.quit(discard),
      report: heard((message) => events.tell(place, message)),
    };
    const remote = where === null ? null : elsewhere(where);
    const link: ServerLink = remote ?? options.local(place, told);
    gear = options.equip(place);
    const kept: Kept = {
      place,
      remote,
      pause() {
        remote?.pause();
        if (link.now === null) answered(PAUSED);
      },
      letGo() {
        isLeft = true;
        answered(LEFT);
        gear.agents.close();
        void link.quit([]);
        link.drop();
      },
    };
    all.push(kept);
    return kept;

    function elsewhere(address: RemoteAddress | string): RemoteLink {
      const origin = typeof address === "string" ? "" : address.origin;
      return options.remote({
        address,
        tokens: credentials.of(origin),
        enter: (code) => invitations.use({ origin, code }),
        ask: heard((asked) => {
          if (asked !== null) {
            state = { is: "asks", ...asked };
            // What was seen of it is behind the question too, for good: it may be another who answers.
            if (credentials.of(origin).read() === null) lists.forget(origin);
            else if (place.at !== null) lists.forget(origin, place.at.project);
            showInHome(place);
          } else if (state.is === "asks") state = { is: "connecting" };
          // Settings have it as the server said it, unless another access was given there since.
          if (asked?.why === "ended" && credentials.of(origin).read() === null)
            servers.ended(origin);
          onChange();
        }),
        onAccount: heard(({ account: { name, ...who }, project, writes }) => {
          account = { name, project, writes };
          servers.signedIn(origin, { name, ...who });
          // Another project of this server may ask the same: it is answered too.
          for (const other of keptOn(origin)) {
            if (other.place.state.is === "asks" && !other.place.state.busy) other.remote?.tryNow();
          }
          onChange();
        }),
        onAway: heard((away) => {
          // Its pages say it themselves, once it lasts (`connection`).
          if (away !== null) state = { is: "away", ...away };
          else if (state.is === "away") state = { is: "connecting" };
          if (away !== null) {
            showInHome(place);
            answered(NO_ANSWER);
          }
          onChange();
        }),
        onLost: heard(() => servers.seen(origin)),
        onTry: heard(onChange),
        onReached: told.onReached,
        onChanged: told.onChanged,
      });
    }
  }

  const local = make(null);
  let home = options.first === null ? local : make(options.first);

  const isHome = (at: RemotePlace | null) =>
    at === null
      ? home === local
      : home.place.at?.origin === at.origin && home.place.at.project === at.project;

  function sweep(): void {
    const unused = all.filter((kept) => kept !== local && kept !== home && !kept.place.tabs.inUse);
    retire(unused);
  }

  function retire(places: readonly Kept[]): void {
    const gone = all.filter((kept) => places.includes(kept));
    for (const kept of gone) opening.delete(kept);
    all = all.filter((kept) => !gone.includes(kept));
    for (const kept of gone) kept.letGo();
  }

  /** The one there is, or why it is none, said by the places on a server first: they are in use. */
  function problemOf(origin: string): PlaceAway | null {
    for (const { place } of keptOn(origin)) {
      const { is, away } = place.connection;
      if (away !== null && (is === "away" || is === "paused")) return away;
    }
    return servers.list().find((server) => server.origin === origin)?.link.problem ?? null;
  }

  function listed(): ServerEntry[] {
    return servers.list().map(({ link, ...server }) => {
      const tries = keptOn(server.origin).flatMap(({ remote }) => remote?.nextTry ?? []);
      if (link.nextTry !== null) tries.push(Date.parse(link.nextTry));
      const problem = problemOf(server.origin);
      const waits = problem !== null && link.paused === null && tries.length > 0;
      const nextTry = waits ? new Date(Math.min(...tries)).toISOString() : null;
      return Object.assign(server, { link: Object.assign(link, { problem, nextTry }) });
    });
  }

  function goTo(at: RemotePlace | null): boolean {
    if (isHome(at)) return false;
    if (at !== null && (!URL.canParse(at.origin) || leaving.has(at.origin))) return false;
    // Whoever opens a project of it wants it.
    if (at !== null && pausedSince(at.origin) !== null) void tryServer(at.origin);
    const there = placeAt(at);
    home = there ?? make(remoteAddress(at!.origin, at!.project));
    store.open(at);
    sweep();
    options.onHome(home.place);
    onChange();
    // Its own words say how it went.
    if (there === undefined) void home.place.link.start();
    return true;
  }

  function stateOfMachine(): PlacesReport["machine"]["state"] {
    const { is } = local.place.state;
    return is === "there" || is === "failed" ? is : "connecting";
  }

  /** Leaves every place of a server, or none. */
  async function leaveServer(origin: string): Promise<boolean> {
    if (leaving.has(origin)) return false;
    const places = keptOn(origin);
    if (places.length === 0) return true;
    leaving.add(origin);
    try {
      if (!(await options.leave(places.map(({ place }) => place)))) return false;
    } finally {
      leaving.delete(origin);
    }
    if (places.includes(home)) goTo(null);
    // Each one still has the token, be it only in what it was asked and has not answered.
    retire(places);
    return true;
  }

  async function tryServer(origin: string): Promise<void> {
    // First: what is asked of the places is of a server no longer paused.
    const looked = servers.tryNow(origin);
    tryPlaces(origin);
    await looked;
  }

  return {
    local: local.place,
    get home() {
      return home.place;
    },
    all: () => all.map(({ place }) => place),
    byId: (id) => all.find(({ place }) => place.id === id)?.place,
    servers,
    lists,
    report() {
      const { at, name, state } = home.place;
      const list = listed();
      return {
        here: at && { ...at, name },
        away:
          state.is === "paused"
            ? {
                step: "network",
                since: state.since,
                message: "It is asked no more: you paused it.",
              }
            : awayFrom(state),
        // Asking the system may ask the person: not before there is something to keep.
        keeps: list.length === 0 && !keeping ? null : credentials.kept,
        machine: { ...store.machine, state: stateOfMachine() },
        servers: list,
      };
    },
    async start() {
      // The one elsewhere may be slow to answer: nothing waits for it.
      if (home !== local) void home.place.link.start();
      await local.place.link.start();
    },
    goTo,
    openDesign(at, path) {
      if (at !== null && (!URL.canParse(at.origin) || leaving.has(at.origin))) return;
      const there = placeAt(at);
      // As one that is away: Home shows it, and asks it again.
      if (there === undefined && pausedSince(at?.origin) !== null) return void goTo(at);
      const kept = there ?? make(remoteAddress(at!.origin, at!.project));
      if (there === undefined) {
        opening.add(kept);
        void kept.place.link.start();
      }
      const { is } = kept.place.state;
      if (is === "asks" || is === "away" || is === "paused") goTo(at);
      // It would open whenever the server is back, over what the person does then.
      if (is === "away" || is === "paused") return;
      kept.place.requests.receive({ type: "projects-open", path }, () => undefined);
      // It was no design.
      sweep();
    },
    mark(origin, mark) {
      store.mark(origin, mark);
      onChange();
    },
    sweep,
    tryNow: tryServer,
    pause(origin) {
      if (problemOf(origin) === null) return;
      for (const kept of keptOn(origin)) kept.pause();
      servers.pause(origin);
    },
    sleep() {
      for (const { place } of all) {
        if (place.at !== null && place.link.now !== null) servers.seen(place.at.origin);
      }
    },
    wake() {
      for (const { remote } of all) remote?.wake();
      servers.wake();
    },
    signIn(id, typed) {
      const asks = all.find(({ place }) => place.id === id);
      if (asks?.place.state.is === "asks") void asks.remote?.signIn(typed);
    },
    code(given, use) {
      if (!keeping) {
        keeping = true;
        onChange();
      }
      return use ? invitations.use(given) : invitations.look(given);
    },
    async signOut(origin) {
      if (!(await leaveServer(origin))) return;
      lists.forget(origin);
      invitations.leave(origin);
      if (!credentials.of(origin).forget()) {
        options.say(`Your access to ${hostOf(origin)} is still on the disk. ${CANNOT_WRITE}`);
      }
      await servers.tryNow(origin);
    },
    async remove(origin) {
      if (!(await leaveServer(origin))) return;
      lists.forget(origin);
      invitations.leave(origin);
      if (servers.remove(origin)) return;
      options.say(
        `${hostOf(origin)} was not removed: what this app keeps to enter it is still on the disk. ` +
          CANNOT_WRITE,
      );
    },
  };
}

/** Nobody is told: the place was left. */
const LEFT = "Its server was left.";

const hostOf = (origin: string) => new URL(origin).host;

const awayFrom = (state: PlaceState): PlaceAway | null => {
  if (state.is !== "away") return null;
  const { is: _, ...away } = state;
  return away;
};
