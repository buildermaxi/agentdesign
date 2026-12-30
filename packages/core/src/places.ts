import { CODE_LENGTH, type InvitationView, readCode, readInvitationView } from "./invitation.ts";
import { exactKeys, isFields, readList } from "./message-fields.ts";
import { hasControl } from "./projects.ts";

/**
 * Where designs are: this machine, or one project of a server elsewhere. A window has tabs of several at
 * once (#108). The app keeps the servers of the person, and shows each with what was last found there.
 */
export type RemotePlace = {
  /** `https://design.example.com`. */
  origin: string;
  /** The project's ID there. */
  project: string;
};

export type ServerProject = { id: string; name: string; writes: boolean };

/** What the last look at a server found. */
export type ServerState =
  /** It was not looked at yet. */
  | { is: "unknown" }
  /** `until`: when the access ends, ISO 8601. */
  | { is: "in"; name: string; until: string }
  /** There is no access kept. `ended`: the server refused the one there was. */
  | { is: "signed-out"; ended?: true }
  /** It does not answer: it is looked at again. */
  | { is: "away" }
  /** Anything else, which `message` says. */
  | { is: "refused"; message: string };

/** What the person calls an environment, this machine or a server, and where they want it: on this device alone. */
export type EnvironmentMark = {
  /** Their own name for it; `null`: its address, or "This computer". */
  label: string | null;
  /** Before those that are not. */
  pinned: boolean;
};

export type ServerEntry = EnvironmentMark & {
  origin: string;
  /** Those it had when it last answered. */
  projects: ServerProject[];
  state: ServerState;
  /** It is being asked now, because the person wants it. */
  busy: boolean;
  link: ServerLinkReport;
};

/** What the app does about the connection to a server (#109). Each time is ISO 8601. */
export type ServerLinkReport = {
  /** When it last let this app in; `null`: not known. */
  lastSeen: string | null;
  /** What keeps it away, from its open designs or the last look at it; `null` while nothing does. */
  problem: PlaceAway | null;
  /** When it is asked again by itself; `null`: it is being asked, or will not be. */
  nextTry: string | null;
  /** Since when the person has it asked no more; `null`: they do not. */
  paused: string | null;
};

/**
 * What an app needs to work on a server elsewhere, in the order it is looked at: the first that
 * fails is what is said, as nothing past it is known. The access of the person and their project come
 * after, and are asked for (`SignInAsked`); then each design, which its own view follows.
 * `network`: nothing answers. `edge`: another sign-in page is in front of the server.
 * `server`: what answers cannot be used, or the address is no server's.
 */
export type AwayStep = "network" | "edge" | "server";
/**
 * `since`: when it was found so, ISO 8601. `outage`: it does not answer, and may again by itself. Without
 * it, somebody has to do what `message` says.
 */
export type PlaceAway = { step: AwayStep; since: string; message: string; outage?: true };

/**
 * Why a person who had an access is asked for one. `ended`: the server refused it. `removed`: it is good,
 * and does not open this project, or no longer.
 */
export type AccessLost = "ended" | "removed";

/**
 * How the server of a page's design is, for the one notice about it (#109). `away`: it is not reached, and is
 * asked again; `away` says why, once that is known. `paused`: the person has it asked no more. `asks`: it is
 * reached, and the person has to sign in, which is asked elsewhere. `failed`: there will be none, for good.
 */
export type PlaceConnection = {
  /** Its host, as a person knows it; `null`: the server of this machine. */
  server: string | null;
  is: "there" | "away" | "paused" | "asks" | "failed";
  away: PlaceAway | null;
  /** It is being asked now. */
  trying: boolean;
};

export type PlacesReport = {
  /** The place whose designs Home lists; `null`: this machine. */
  here: (RemotePlace & { name: string | null }) | null;
  /** Why the server of that place cannot be used now; `null` while it can. */
  away: PlaceAway | null;
  /**
   * What lets the person in is kept for the next start: the system has a safe place for it. `null`:
   * it was not asked yet, as there is nothing to keep.
   */
  keeps: boolean | null;
  /** This machine. `failed`: it has no server, for good. */
  machine: EnvironmentMark & { state: "connecting" | "there" | "failed" };
  servers: ServerEntry[];
};

/**
 * What a server is called: the name the person gave it, else its address, as `design.example.com`. With two
 * of one name, each has its address after it.
 */
export function environmentName(
  servers: readonly Pick<ServerEntry, "origin" | "label">[],
  origin: string,
): string {
  const host = origin.replace(/^https?:\/\//, "");
  const label = servers.find((server) => server.origin === origin)?.label ?? null;
  if (label === null) return host;
  const isShared = servers.some((server) => server.origin !== origin && server.label === label);
  return isShared ? `${label} (${host})` : label;
}

/** The longest name a person may give an environment. */
export const MAX_LABEL_LENGTH = 60;

/** `value` as the name of an environment, `null` when it says nothing; `undefined`: it cannot be one. */
export function readLabel(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== "string" || hasControl(value)) return undefined;
  const label = value.trim();
  if (label.length > MAX_LABEL_LENGTH) return undefined;
  return label === "" ? null : label;
}

function readMark({ label, pinned }: Record<string, unknown>): EnvironmentMark | undefined {
  const read = readLabel(label);
  return read !== undefined && typeof pinned === "boolean" ? { label: read, pinned } : undefined;
}

function readMachine(value: unknown): PlacesReport["machine"] | undefined {
  if (!isFields(value) || exactKeys(value, ["label", "pinned", "state"]) !== undefined) {
    return undefined;
  }
  const { state } = value;
  const mark = readMark(value);
  if (state !== "connecting" && state !== "there" && state !== "failed") return undefined;
  return mark && { ...mark, state };
}

/** The most servers kept. */
export const MAX_SERVERS = 100;
const MAX_PROJECTS = 10_000;
/** The longest address of a server. */
const MAX_ORIGIN_LENGTH = 512;
const MAX_PORT = 65_535;

/** Whether `value` is the origin of a server elsewhere: in clear, one of this machine alone. */
export const isServerOrigin = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length <= MAX_ORIGIN_LENGTH &&
  ORIGIN.test(value) &&
  Number(/:(\d+)$/.exec(value)?.[1] ?? 0) <= MAX_PORT;

const ORIGIN =
  /^(?:https:\/\/(?:[a-z0-9._-]+|\[[0-9a-f:.]+\])|http:\/\/(?:localhost|127\.0\.0\.1))(?::\d{1,5})?$/;

const isProjectId = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{1,64}$/.test(value);

export function readRemotePlace(value: unknown): RemotePlace | undefined {
  if (!isFields(value) || exactKeys(value, ["origin", "project"]) !== undefined) return undefined;
  const { origin, project } = value;
  return isServerOrigin(origin) && isProjectId(project) ? { origin, project } : undefined;
}

export function readServerProjects(value: unknown): ServerProject[] | undefined {
  return readList(value, MAX_PROJECTS, (one) => {
    if (!isFields(one) || exactKeys(one, ["id", "name", "writes"]) !== undefined) return undefined;
    const { id, name, writes } = one;
    return isProjectId(id) && typeof name === "string" && typeof writes === "boolean"
      ? { id, name, writes }
      : undefined;
  });
}

function readServerState(value: unknown): ServerState | undefined {
  if (!isFields(value)) return undefined;
  const { is, name, until, message } = value;
  switch (is) {
    case "unknown":
    case "away":
      return exactKeys(value, ["is"]) === undefined ? { is } : undefined;
    case "signed-out":
      if (value.ended === undefined) return exactKeys(value, ["is"]) ? undefined : { is };
      return exactKeys(value, ["is", "ended"]) === undefined && value.ended === true
        ? { is, ended: true }
        : undefined;
    case "in":
      return exactKeys(value, ["is", "name", "until"]) === undefined &&
        typeof name === "string" &&
        typeof until === "string"
        ? { is, name, until }
        : undefined;
    case "refused":
      return exactKeys(value, ["is", "message"]) === undefined && typeof message === "string"
        ? { is, message }
        : undefined;
    default:
      return undefined;
  }
}

function readServerEntry(value: unknown): ServerEntry | undefined {
  const keys = ["origin", "projects", "state", "busy", "link", "label", "pinned"];
  if (!isFields(value) || exactKeys(value, keys) !== undefined) return undefined;
  const { origin, busy } = value;
  const projects = readServerProjects(value.projects);
  const state = readServerState(value.state);
  const link = readServerLink(value.link);
  if (!isServerOrigin(origin) || typeof busy !== "boolean") return undefined;
  const mark = readMark(value);
  return projects && state && link && mark && { origin, projects, state, busy, link, ...mark };
}

const isTextOrNull = (value: unknown): value is string | null =>
  value === null || typeof value === "string";

function readServerLink(value: unknown): ServerLinkReport | undefined {
  const keys = ["lastSeen", "problem", "nextTry", "paused"];
  if (!isFields(value) || exactKeys(value, keys) !== undefined) return undefined;
  const { lastSeen, nextTry, paused } = value;
  const problem = value.problem === null ? null : readAway(value.problem);
  if (problem === undefined || !isTextOrNull(lastSeen)) return undefined;
  if (!isTextOrNull(nextTry) || !isTextOrNull(paused)) return undefined;
  return { lastSeen, problem, nextTry, paused };
}

export function readPlaceConnection(value: unknown): PlaceConnection | undefined {
  const keys = ["server", "is", "away", "trying"];
  if (!isFields(value) || exactKeys(value, keys) !== undefined) return undefined;
  const { server, is, trying } = value;
  const away = value.away === null ? null : readAway(value.away);
  if (away === undefined || !isTextOrNull(server) || typeof trying !== "boolean") return undefined;
  return is === "there" || is === "away" || is === "paused" || is === "asks" || is === "failed"
    ? { server, is, away, trying }
    : undefined;
}

export function readPlacesReport(value: unknown): PlacesReport | undefined {
  const keys = ["here", "away", "keeps", "machine", "servers"];
  if (!isFields(value) || exactKeys(value, keys) !== undefined) return undefined;
  const { keeps } = value;
  const here = value.here === null ? null : readHere(value.here);
  const away = value.away === null ? null : readAway(value.away);
  const servers = readList(value.servers, MAX_SERVERS, readServerEntry);
  const machine = readMachine(value.machine);
  if (here === undefined || away === undefined || servers === undefined) return undefined;
  if (machine === undefined) return undefined;
  if (keeps !== null && typeof keeps !== "boolean") return undefined;
  return { here, away, keeps, machine, servers };
}

function readHere(value: unknown): PlacesReport["here"] | undefined {
  if (!isFields(value)) return undefined;
  const { name, ...rest } = value;
  const place = readRemotePlace(rest);
  return place !== undefined && (name === null || typeof name === "string")
    ? { ...place, name }
    : undefined;
}

function readAway(value: unknown): PlaceAway | undefined {
  if (!isFields(value)) return undefined;
  const { outage, ...rest } = value;
  if (exactKeys(rest, ["step", "since", "message"]) !== undefined) return undefined;
  if (outage !== undefined && outage !== true) return undefined;
  const { step, since, message } = rest;
  return (step === "network" || step === "edge" || step === "server") &&
    typeof since === "string" &&
    typeof message === "string"
    ? { step, since, message, ...(outage === true ? { outage } : {}) }
    : undefined;
}

/** A one-time code for the server at `origin`. */
export type GivenCode = { origin: string; code: string };

/** `undefined` when it is not one: nothing of it is said, as all of it is secret. */
export function readGivenCode(value: Record<string, unknown>): GivenCode | undefined {
  const { origin, code } = value;
  // As `readCode` gives it: no more, and no less.
  if (typeof code !== "string" || code.length !== CODE_LENGTH || readCode(code) !== code) {
    return undefined;
  }
  return isServerOrigin(origin) ? { origin, code } : undefined;
}

/** What came of a code. */
export type CodeAnswer =
  /** It is good, for this: it was not used. */
  | { is: "good"; invitation: InvitationView }
  /** It was used: this app is signed in there, and the server is in the list. */
  | { is: "in" }
  /** `of`: what the person has to look at again. */
  | { is: "refused"; of: CodePart; message: string };
export type CodePart = "address" | "code";

export function readCodeAnswer(value: unknown): CodeAnswer | undefined {
  if (!isFields(value)) return undefined;
  const { is, of, message } = value;
  if (is === "in") return exactKeys(value, ["is"]) === undefined ? { is } : undefined;
  if (is === "good") {
    const invitation = readInvitationView(value.invitation);
    return invitation && exactKeys(value, ["is", "invitation"]) === undefined
      ? { is, invitation }
      : undefined;
  }
  if (is !== "refused" || exactKeys(value, ["is", "of", "message"]) !== undefined) return undefined;
  return (of === "address" || of === "code") && typeof message === "string"
    ? { is, of, message }
    : undefined;
}

/**
 * What Settings copy: one of these commands, the address of a server, or that of its MCP server, with `null`
 * for this machine's.
 */
export type PlaceText = keyof typeof SERVER_COMMANDS | { origin: string } | { mcp: string | null };

export function readPlaceText(value: unknown): PlaceText | undefined {
  if (value === "install" || value === "up") return value;
  if (!isFields(value)) return undefined;
  if (exactKeys(value, ["mcp"]) === undefined) {
    const { mcp } = value;
    return mcp === null || isServerOrigin(mcp) ? { mcp } : undefined;
  }
  if (exactKeys(value, ["origin"]) !== undefined) return undefined;
  return isServerOrigin(value.origin) ? { origin: value.origin } : undefined;
}

/** What installs a server on a Linux machine, then starts it. */
export const SERVER_COMMANDS = {
  // Not `curl … | sh`, which passes for a success when the download fails. The installer cannot change the PATH of
  // the shell it is run from, where `up` comes next.
  install:
    'curl -fsSL -o install-agentdesign.sh https://github.com/buildermaxi/agentdesign/releases/latest/download/install.sh && sh install-agentdesign.sh && export PATH="$HOME/.local/bin:$PATH"',
  up: "agentdesign up",
} as const;
