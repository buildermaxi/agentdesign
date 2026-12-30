import {
  type AgentClient,
  type AgentServerStatus,
  MAX_TABS,
  type McpReport,
  type McpWatch,
  type ServerEntry,
} from "@opendesign/core";
import { PAUSED } from "./page-requests.ts";
import type { Place } from "./places.ts";

/**
 * The MCP servers as the window's pages show them (#138): in Settings → MCP, any that the person may use, and in
 * the dialog that connects an agent, that of the design it is over. A server elsewhere has one address for all
 * its projects, but tells of the agents of each apart, and only of those the app has open.
 */
export type McpWatches<Page extends object> = {
  /** What `page` shows from now on, `null` for nothing. */
  watch(page: Page, of: McpWatch | null): void;
  isWatching(page: Page): boolean;
  /** Whether what `page` shows tells of `place`. */
  tellsOf(page: Page, place: Place): boolean;
  /** The place whose agent is being connected there, or would be: `null` with nothing open of that server. */
  placeOf(page: Page): Place | null;
  /**
   * The place that a snippet copied there is for, `null` with nothing open of that server: the one in front,
   * whose design the agent is to read. What was being connected to the server from another place ends.
   */
  startIn(page: Page): Place | null;
  /** What to tell `page`; `null` when it shows none. */
  report(page: Page): McpReport | null;
  /** Where agents reach the server of `origin`, or `null` while they do not. */
  addressOf(origin: string | null): string | null;
};

export type McpWatchesOptions<Page extends object> = {
  places: {
    readonly local: Place;
    all(): readonly Place[];
    report(): { servers: readonly ServerEntry[] };
  };
  /** The place of what `page` shows, or showed before Settings. */
  here(page: Page): Place;
  bridge: string;
  client(): AgentClient;
};

const NOT_SIGNED_IN = "You are not signed in to this server.";

export function createMcpWatches<Page extends object>(
  options: McpWatchesOptions<Page>,
): McpWatches<Page> {
  const { places, here } = options;
  const watched = new WeakMap<Page, McpWatch>();

  const placesOf = (origin: string | null) =>
    places
      .all()
      .filter((place) => (origin === null ? place === places.local : place.at?.origin === origin));

  /** The server a page shows, and what is open of it: the place in front first. */
  function shown(page: Page): { origin: string | null; open: readonly Place[] } | null {
    const of = watched.get(page);
    if (of === undefined) return null;
    const front = here(page);
    const origin = of === "here" ? (front.at?.origin ?? null) : of.origin;
    const its = placesOf(origin);
    if (of === "here" || its.includes(front)) {
      return { origin, open: [front, ...its.filter((place) => place !== front)] };
    }
    return { origin, open: its };
  }

  /** The open ones that may be told of: not one that asks who the person is. */
  const allowed = (page: Page) =>
    (shown(page)?.open ?? []).filter(({ state }) => state.is !== "asks");

  /** One that answers the app says how the server is, whichever it is of. */
  function serverOf(origin: string | null, open: readonly Place[]): AgentServerStatus {
    const place = open.find(({ link }) => link.now !== null) ?? open[0];
    if (place !== undefined) return placeStatus(place);
    const entry = places.report().servers.find((server) => server.origin === origin);
    return entry === undefined
      ? { state: "off", reason: "failed", message: "This server is not in your list." }
      : entryStatus(entry);
  }

  return {
    watch(page, of) {
      if (of === null) watched.delete(page);
      else watched.set(page, of);
    },
    isWatching: (page) => watched.has(page),
    tellsOf: (page, place) => shown(page)?.open.includes(place) === true,
    placeOf: (page) => connecting(allowed(page)),
    startIn(page) {
      const [place = null, ...others] = allowed(page);
      for (const { agents } of others) agents.setups.end(null);
      return place;
    },
    report(page) {
      const of = shown(page);
      if (of === null) return null;
      const { origin, open } = of;
      const told = allowed(page);
      return {
        origin,
        server: serverOf(origin, open),
        bridge: options.bridge,
        client: options.client(),
        logs: told.slice(0, MAX_TABS).map(({ at, name, agents: { activity } }) => ({
          project: at === null ? null : (name ?? "A project"),
          agents: activity.agents,
          calls: activity.calls,
        })),
        setup: connecting(told)?.agents.setups.report() ?? null,
      };
    },
    addressOf(origin) {
      const server = serverOf(origin, placesOf(origin));
      return server.state === "on" ? server.url : null;
    },
  };
}

/** Where an agent is being connected, or else the first. */
const connecting = (open: readonly Place[]): Place | null =>
  open.find(({ agents }) => agents.setups.report() !== null) ?? open[0] ?? null;

/** What a place says of its server. */
function placeStatus({ link, state, notice }: Place): AgentServerStatus {
  const agents = link.now?.agents;
  if (agents === undefined) {
    if (state.is === "connecting" && notice === null) {
      const message = link.remote
        ? "The server has not answered yet."
        : "agentdesign's server is starting.";
      return { state: "waiting", message };
    }
    const said =
      state.is === "away" || state.is === "failed"
        ? state.message
        : state.is === "paused"
          ? PAUSED
          : state.is === "asks"
            ? NOT_SIGNED_IN
            : "The server does not answer now.";
    return { state: "off", reason: "failed", message: notice ?? said };
  }
  return agents.on
    ? { state: "on", url: agents.url, remote: link.remote }
    : { state: "off", reason: agents.reason, message: agents.message };
}

/** The same of a server with nothing open, as Settings look at it. */
function entryStatus({ origin, state, link }: ServerEntry): AgentServerStatus {
  if (state.is === "signed-out") return { state: "off", reason: "failed", message: NOT_SIGNED_IN };
  if (link.paused !== null) return { state: "off", reason: "failed", message: PAUSED };
  if (link.problem !== null) {
    return { state: "off", reason: "failed", message: link.problem.message };
  }
  return state.is === "in"
    ? { state: "on", url: `${origin}/mcp`, remote: true }
    : { state: "waiting", message: "The server has not answered yet." };
}
