import { CODE_LENGTH, type InvitationView, readCode, readInvitationView } from "./invitation.ts";
import { exactKeys, isFields, readList } from "./message-fields.ts";

/**
 * Where a window works: this machine, or one project of a server elsewhere. The app keeps the
 * servers of the person, and shows each with what was last found there.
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
  /** The access ended, or there is none kept. */
  | { is: "signed-out" }
  /** It does not answer: it is looked at again. */
  | { is: "away" }
  /** What is in front of it (Cloudflare Access) did not let the app in. */
  | { is: "stopped" }
  /** Anything else, which `message` says. */
  | { is: "refused"; message: string };

export type ServerEntry = {
  origin: string;
  /** Those it had when it last answered. */
  projects: ServerProject[];
  state: ServerState;
  /** It is being asked now, because the person wants it. */
  busy: boolean;
  /** The app has something to show what is in front of it. */
  access: boolean;
};

/**
 * What a window needs to work on a server elsewhere, in the order it is looked at: the first that
 * fails is what is said, as nothing past it is known. The access of the person and their project come
 * after, and are asked for (`SignInAsked`); then each design, which its own view follows.
 * `network`: nothing answers. `edge`: what is in front of the server did not let the app in.
 * `server`: what answers cannot be used, or the address is no server's.
 */
export type AwayStep = "network" | "edge" | "server";
/** `since`: when it was found so, ISO 8601. */
export type PlaceAway = { step: AwayStep; since: string; message: string };

export type PlacesReport = {
  /** Where the window is; `null`: on this machine. */
  here: (RemotePlace & { name: string | null }) | null;
  /** Why the server the window is on cannot be used now; `null` while it can. */
  away: PlaceAway | null;
  /** The window's own server ends with it: the agents connected to this machine stop. */
  ends: boolean;
  /** The window is going to another place. */
  leaving: boolean;
  /**
   * What lets the person in is kept for the next start: the system has a safe place for it. `null`:
   * it was not asked yet, as there is nothing to keep.
   */
  keeps: boolean | null;
  servers: ServerEntry[];
};

/** The most servers kept. */
export const MAX_SERVERS = 100;
const MAX_PROJECTS = 10_000;
/** The longest address of a server, and the longest value sent for what is in front of it. */
const MAX_ORIGIN_LENGTH = 512;
const MAX_PORT = 65_535;
const MAX_ACCESS_LENGTH = 1024;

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
    case "signed-out":
    case "away":
    case "stopped":
      return exactKeys(value, ["is"]) === undefined ? { is } : undefined;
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
  const keys = ["origin", "projects", "state", "busy", "access"];
  if (!isFields(value) || exactKeys(value, keys) !== undefined) return undefined;
  const { origin, busy, access } = value;
  const projects = readServerProjects(value.projects);
  const state = readServerState(value.state);
  if (!isServerOrigin(origin) || typeof busy !== "boolean" || typeof access !== "boolean") {
    return undefined;
  }
  return projects && state && { origin, projects, state, busy, access };
}

export function readPlacesReport(value: unknown): PlacesReport | undefined {
  const keys = ["here", "away", "ends", "leaving", "keeps", "servers"];
  if (!isFields(value) || exactKeys(value, keys) !== undefined) return undefined;
  const { ends, leaving, keeps } = value;
  const here = value.here === null ? null : readHere(value.here);
  const away = value.away === null ? null : readAway(value.away);
  const servers = readList(value.servers, MAX_SERVERS, readServerEntry);
  if (here === undefined || away === undefined || servers === undefined) return undefined;
  if (typeof ends !== "boolean" || typeof leaving !== "boolean") return undefined;
  if (keeps !== null && typeof keeps !== "boolean") return undefined;
  return { here, away, ends, leaving, keeps, servers };
}

function readHere(value: unknown): PlacesReport["here"] | undefined {
  if (!isFields(value)) return undefined;
  const { name, ...rest } = value;
  const place = readRemotePlace(rest);
  return place !== undefined && (name === null || typeof name === "string")
    ? { ...place, name }
    : undefined;
}

function readAway(value: unknown): PlacesReport["away"] | undefined {
  if (!isFields(value) || exactKeys(value, ["step", "since", "message"]) !== undefined) {
    return undefined;
  }
  const { step, since, message } = value;
  return (step === "network" || step === "edge" || step === "server") &&
    typeof since === "string" &&
    typeof message === "string"
    ? { step, since, message }
    : undefined;
}

/**
 * A one-time code for the server at `origin`, and what to show the Cloudflare Access in front of it:
 * two empty texts for what is kept already, if anything is.
 */
export type GivenCode = { origin: string; code: string; clientId: string; clientSecret: string };

/** Whether `value` may be sent for what is in front of a server. */
export const isAccessText = (value: unknown): value is string =>
  typeof value === "string" && value.length <= MAX_ACCESS_LENGTH;

/** `undefined` when it is not one: nothing of it is said, as all of it is secret. */
export function readGivenCode(value: Record<string, unknown>): GivenCode | undefined {
  const { origin, code, clientId, clientSecret } = value;
  // As `readCode` gives it: no more, and no less.
  if (typeof code !== "string" || code.length !== CODE_LENGTH || readCode(code) !== code) {
    return undefined;
  }
  return isServerOrigin(origin) && isAccessText(clientId) && isAccessText(clientSecret)
    ? { origin, code, clientId, clientSecret }
    : undefined;
}

/** What came of a code. */
export type CodeAnswer =
  /** It is good, for this: it was not used. */
  | { is: "good"; invitation: InvitationView }
  /** It was used: this app is signed in there, and the server is in the list. */
  | { is: "in" }
  /** `of`: what the person has to look at again. */
  | { is: "refused"; of: CodePart; message: string };
export type CodePart = "address" | "code" | "access";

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
  return (of === "address" || of === "code" || of === "access") && typeof message === "string"
    ? { is, of, message }
    : undefined;
}

/** What the Servers section copies: one of these commands, or the address of a server. */
export type PlaceText = keyof typeof SERVER_COMMANDS | { origin: string };

export function readPlaceText(value: unknown): PlaceText | undefined {
  if (value === "install" || value === "up") return value;
  if (!isFields(value) || exactKeys(value, ["origin"]) !== undefined) return undefined;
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
