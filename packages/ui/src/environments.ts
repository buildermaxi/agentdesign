import {
  type AwayStep,
  type EnvironmentMark,
  environmentName,
  type ListedDesign,
  type PlaceList,
  type PlacesReport,
  type Platform,
  type RemotePlace,
  type ServerProject,
  type ServerState,
} from "@opendesign/core";
import { hostOf, namesOf, ThisMachine } from "./place-names.ts";
import { timeAt } from "./time-ago.ts";

/** How an environment is, in a few words: `problem` when there is something to do about it. */
export type Availability = {
  is: "available" | "connecting" | "away" | "signed-out" | "refused";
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
  for (const { origin, label, pinned, projects, state, busy } of servers) {
    // Home knows it first, for the one it lists.
    const step = here?.origin === origin ? away?.step : undefined;
    const isOut = state.is === "signed-out";
    all.push({
      origin,
      label,
      pinned,
      name: environmentName(servers, origin),
      availability: busy ? CONNECTING : availabilityOf(state, step),
      projects: isOut ? [] : projects,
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
      availability: availabilityOf({ is: "unknown" }, away?.step),
      projects: [{ id: here.project, name: here.name ?? "A project", writes: true }],
      kept: false,
    });
  }
  return [...all.filter(({ pinned }) => pinned), ...all.filter(({ pinned }) => !pinned)];
}

function availabilityOf(state: ServerState, step: AwayStep | undefined): Availability {
  switch (state.is) {
    case "signed-out":
      return { is: "signed-out", text: "Signed out" };
    case "refused":
      return { is: "refused", text: state.message };
    case "away":
      return AWAY;
    default:
      if (step === "network") return AWAY;
      if (step !== undefined) return BLOCKED;
      return state.is === "in" ? AVAILABLE : CONNECTING;
  }
}

const AVAILABLE: Availability = { is: "available", text: "Available" };
const CONNECTING: Availability = { is: "connecting", text: "Connecting…" };
const BLOCKED: Availability = { is: "away", text: "Cannot be used now" };
const AWAY: Availability = { is: "away", text: "Does not answer" };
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

type Missed = "away" | "old" | "refused" | "refused-old" | "signed-out" | "closed" | "unasked";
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
    // Something answers there: the column says what is wrong with it.
    const cannot = availability.is === "refused" || availability === BLOCKED;
    if (availability.is === "signed-out") {
      missed.push({ environment: name, project: null, why: "signed-out", listed: 0 });
      continue;
    }
    for (const { place, project } of places) {
      const isHere = isPlace(place, options.here);
      if (options.except && isHere) continue;
      const list = lists.find((one) => isPlace(one.place, place));
      const miss = (why: Missed, listed = 0) =>
        missed.push({ environment: name, project, why, listed });
      // One that is not in the person's list yet is asked by Home alone, which says it is away.
      if (list === undefined && !kept && availability.is === "away")
        miss(cannot ? "refused" : "away");
      else if (list === undefined || list.state === "asking") asking.add(name);
      else if (list.state === "closed" || list.state === "unasked") miss(list.state);
      else if (list.listed === null) miss(cannot ? "refused" : "away");
      else {
        const away = list.state === "away";
        if (away) miss(cannot ? "refused-old" : "old", Date.parse(list.listed));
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
  "old",
  "refused-old",
  "away",
  "refused",
  "signed-out",
  "closed",
  "unasked",
];
const NOTES: Readonly<Record<Missed, (names: string, many: boolean, listed: string) => string>> = {
  old: (names, many, listed) =>
    `${names} ${many ? "do" : "does"} not answer: searched as last seen, on ${listed}.`,
  away: (names, many) => `${names} ${many ? "do" : "does"} not answer: not searched.`,
  refused: (names) => `${names} cannot be used now: not searched.`,
  "refused-old": (names, _, listed) =>
    `${names} cannot be used now: searched as last seen, on ${listed}.`,
  "signed-out": (names) => `You are signed out of ${names}: not searched.`,
  closed: (names) => `Your access does not open ${names} now: not searched.`,
  unasked: (names, many) =>
    `${names} ${many ? "have" : "has"} too many designs to search from here: open ${many ? "each" : "it"} to search it.`,
};
