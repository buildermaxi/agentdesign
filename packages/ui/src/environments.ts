import {
  type EnvironmentMark,
  environmentName,
  type ListedDesign,
  type PlaceAway,
  type PlaceList,
  type PlacesReport,
  type Platform,
  type RemotePlace,
  type ServerEntry,
  type ServerProject,
} from "@opendesign/core";
import { hostOf, namesOf, ThisMachine } from "./place-names.ts";
import { timeAt } from "./time-ago.ts";

/**
 * How an environment is, in a few words: those of Settings and of the notice over a design. `paused`: the
 * person has it asked no more. `ended`: signed out by its server.
 */
export type Availability = {
  is: "available" | "connecting" | "away" | "paused" | "signed-out" | "ended" | "refused";
  text: string;
};

/** This machine or a server, as Home shows it (#108). */
export type Environment = EnvironmentMark & {
  /** `null`: this machine. */
  origin: string | null;
  name: string;
  availability: Availability;
  /** Those the person may open now: none of one that knows them no more. */
  projects: ServerProject[];
  /** It is one of the person's list: it can be named and pinned. */
  kept: boolean;
};

export const isPlace = (a: RemotePlace | null, b: RemotePlace | null) =>
  a?.origin === b?.origin && a?.project === b?.project;

/** What the person calls this machine, else what everyone does. */
export const machineName = (places: PlacesReport | null, platform: Platform) =>
  places?.machine.label ?? ThisMachine(platform);

/** Whether Home has more than this machine to show. */
export const hasEnvironments = ({ servers, here, away }: PlacesReport) =>
  servers.length > 0 || here !== null || away !== null;

/** The environments of the person: those they pinned first, then this machine and its servers. */
export function environmentsOf(places: PlacesReport, platform: Platform): Environment[] {
  const { here, away, machine, servers } = places;
  const all: Environment[] = [
    {
      ...machine,
      origin: null,
      name: machineName(places, platform),
      availability: MACHINE[machine.state],
      projects: [],
      kept: true,
    },
  ];
  for (const server of servers) {
    const { origin, label, pinned, projects } = server;
    all.push({
      origin,
      label,
      pinned,
      name: environmentName(servers, origin),
      availability: availabilityOf(server),
      projects: server.state.is === "signed-out" ? [] : projects,
      kept: true,
    });
  }
  // One the app was started on, before the person signed in there.
  if (here !== null && !servers.some(({ origin }) => origin === here.origin)) {
    all.push({
      origin: here.origin,
      label: null,
      pinned: false,
      name: hostOf(here.origin),
      availability: away === null ? CONNECTING : unusable(away),
      projects: [{ id: here.project, name: here.name ?? "A project", writes: true }],
      kept: false,
    });
  }
  return [...all.filter(({ pinned }) => pinned), ...all.filter(({ pinned }) => !pinned)];
}

/** Whether the person has to sign in there before anything. */
export const isSignedOut = ({ is }: Availability) => is === "signed-out" || is === "ended";

function availabilityOf({ state, busy, link }: ServerEntry): Availability {
  // First: an access that ended is no outage, whatever its server does since.
  if (state.is === "signed-out") return state.ended === true ? ENDED : SIGNED_OUT;
  if (link.paused !== null) return PAUSED;
  if (link.problem !== null) return busy ? TRYING : unusable(link.problem);
  // Each of the last two has its problem, but while it is asked again.
  if (state.is === "away" || state.is === "refused") return TRYING;
  return state.is === "in" && !busy ? AVAILABLE : CONNECTING;
}

const unusable = ({ step, outage, message }: PlaceAway): Availability =>
  step === "network" || outage === true ? AWAY : { is: "refused", text: message };

const AVAILABLE: Availability = { is: "available", text: "Available" };
const CONNECTING: Availability = { is: "connecting", text: "Connecting…" };
const TRYING: Availability = { is: "connecting", text: "Trying now…" };
const AWAY: Availability = { is: "away", text: "Does not answer" };
const PAUSED: Availability = { is: "paused", text: "Reconnecting is paused" };
const SIGNED_OUT: Availability = { is: "signed-out", text: "Signed out" };
const ENDED: Availability = { is: "ended", text: "Your access ended" };
const MACHINE: Readonly<Record<PlacesReport["machine"]["state"], Availability>> = {
  there: AVAILABLE,
  connecting: { is: "connecting", text: "Starting…" },
  failed: { is: "refused", text: "Its server did not start" },
};

/** What a place has for a search. */
export type Found = {
  place: RemotePlace | null;
  title: string;
  /** Its server does not answer: these are the designs it had. */
  away: boolean;
  designs: ListedDesign[];
};
export type Search = {
  found: Found[];
  /** The environments that did not say yet what they have. */
  asking: string[];
  /** What was not searched, or not as it is now, and why: a sentence each. */
  notes: string[];
};

/** Why its server has nothing to say now: what it had is searched (`-old`), if anything is known of it. */
type Silent = "away" | "refused" | "paused";
type Missed = Silent | `${Silent}-old` | "signed-out" | "ended" | "closed" | "unasked";
type Miss = { environment: string; project: string | null; why: Missed; listed: number };

/**
 * What a search of every place looks in, `except` the one Home lists itself, by the order of `environments`.
 * One that was not asked, or did not answer, is named: "no result" is never said of it.
 */
export function searchIn(
  environments: readonly Environment[],
  lists: readonly PlaceList[],
  options: { here: RemotePlace | null; except: boolean },
): Search {
  const found: Found[] = [];
  const asking = new Set<string>();
  const missed: Miss[] = [];
  /** Of each environment, how many places were looked at. */
  const counts = new Map<string, number>();
  for (const { origin, name, availability, projects, kept } of environments) {
    const places =
      origin === null
        ? [{ place: null, project: null }]
        : projects.map((one) => ({ place: { origin, project: one.id }, project: one.name }));
    counts.set(name, places.length);
    const { is } = availability;
    if (is === "signed-out" || is === "ended") {
      missed.push({ environment: name, project: null, why: is, listed: 0 });
      continue;
    }
    // As the column says it.
    const silent: Silent = is === "refused" || is === "paused" ? is : "away";
    for (const { place, project } of places) {
      const isHere = isPlace(place, options.here);
      if (options.except && isHere) continue;
      const list = lists.find((one) => isPlace(one.place, place));
      const miss = (why: Missed, listed = 0) =>
        missed.push({ environment: name, project, why, listed });
      // One that is not in the person's list yet is asked by Home alone, which says it is away.
      if (list === undefined && !kept && is !== "connecting") miss(silent);
      else if (list === undefined || list.state === "asking") asking.add(name);
      else if (list.state === "closed" || list.state === "unasked") miss(list.state);
      else if (list.listed === null) miss(silent);
      else {
        const away = list.state === "away";
        if (away) miss(`${silent}-old`, Date.parse(list.listed));
        const title = placeTitle(name, project);
        const one = { place, title, away, designs: list.designs };
        if (isHere) found.unshift(one);
        else found.push(one);
      }
    }
  }
  return { found, asking: [...asking], notes: notesOf(missed, counts) };
}

/** `Shop · Studio`, or the machine alone. */
export const placeTitle = (environment: string, project: string | null) =>
  project === null ? environment : `${project} · ${environment}`;

function notesOf(missed: readonly Miss[], counts: ReadonlyMap<string, number>): string[] {
  return WHYS.flatMap((why) => {
    const its = missed.filter((one) => one.why === why);
    if (its.length === 0) return [];
    const names = new Set(
      its.map(({ environment, project }) => {
        const of = its.filter((one) => one.environment === environment);
        const isWhole = of.length === counts.get(environment);
        return isWhole ? environment : placeTitle(environment, project);
      }),
    );
    const listed = Math.min(...its.map((one) => one.listed));
    return [NOTES[why](namesOf([...names]), names.size > 1, timeAt(listed))];
  });
}

const WHYS: readonly Missed[] = [
  "away-old",
  "refused-old",
  "paused-old",
  "away",
  "refused",
  "paused",
  "signed-out",
  "ended",
  "closed",
  "unasked",
];
const NOTES: Readonly<Record<Missed, (names: string, many: boolean, listed: string) => string>> = {
  "away-old": (names, many, listed) =>
    `${names} ${many ? "do" : "does"} not answer: searched as last seen, on ${listed}.`,
  away: (names, many) => `${names} ${many ? "do" : "does"} not answer: not searched.`,
  refused: (names) => `${names} cannot be used now: not searched.`,
  "refused-old": (names, _, listed) =>
    `${names} cannot be used now: searched as last seen, on ${listed}.`,
  paused: (names) => `Reconnecting to ${names} is paused: not searched.`,
  "paused-old": (names, _, listed) =>
    `Reconnecting to ${names} is paused: searched as last seen, on ${listed}.`,
  ended: (names) => `Your access to ${names} ended: not searched.`,
  "signed-out": (names) => `You are signed out of ${names}: not searched.`,
  closed: (names) => `Your access does not open ${names} now: not searched.`,
  unasked: (names, many) =>
    `${names} ${many ? "have" : "has"} too many designs to search from here: open ${many ? "each" : "it"} to search it.`,
};
