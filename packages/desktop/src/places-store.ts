import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  type EnvironmentMark,
  isServerOrigin,
  MAX_SERVERS,
  readLabel,
  readRemotePlace,
  readServerProjects,
  type RemotePlace,
  type ServerProject,
} from "@opendesign/core";

export type KeptServer = EnvironmentMark & {
  origin: string;
  projects: ServerProject[];
  /** When it last let this app in, ISO 8601. */
  seen?: string;
};
type Kept = { servers: KeptServer[]; last: RemotePlace | null; machine: EnvironmentMark };
const NO_MARK: EnvironmentMark = { label: null, pinned: false };

/** The servers of the person, and where the window last was: no secret among them. */
export type PlacesStore = {
  readonly servers: readonly KeptServer[];
  /** The place the app starts on; `null`: this machine. */
  readonly last: RemotePlace | null;
  /** What the person calls this machine, and where they want it. */
  readonly machine: EnvironmentMark;
  /** Adds a server at the end, or changes the projects of one there. */
  keep(server: Pick<KeptServer, "origin" | "projects" | "seen">): void;
  /** Names a server and pins it, or this machine with `null`. It goes with the server. */
  mark(origin: string | null, mark: EnvironmentMark): void;
  remove(origin: string): void;
  open(place: RemotePlace | null): void;
};

export function createPlacesStore(path: string): PlacesStore {
  let now = read(path);
  function change(next: Partial<Kept>): void {
    const before = JSON.stringify(now);
    now = { ...now, ...next };
    if (JSON.stringify(now) === before) return;
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(now, null, 2));
    } catch (error) {
      // The window goes on with what it has, until it closes.
      console.error("The servers could not be kept:", error);
    }
  }
  return {
    get servers() {
      return now.servers;
    },
    get last() {
      return now.last;
    },
    get machine() {
      return now.machine;
    },
    keep(server) {
      const at = now.servers.findIndex(({ origin }) => origin === server.origin);
      if (at < 0 && now.servers.length >= MAX_SERVERS) return;
      change({
        servers:
          at < 0
            ? [...now.servers, { ...server, ...NO_MARK }]
            : now.servers.with(at, { ...now.servers[at]!, ...server }),
      });
    },
    mark(origin, { label, pinned }) {
      const mark = { label, pinned };
      if (origin === null) return change({ machine: mark });
      change({
        servers: now.servers.map((one) => (one.origin === origin ? { ...one, ...mark } : one)),
      });
    },
    remove(origin) {
      change({
        servers: now.servers.filter((server) => server.origin !== origin),
        last: now.last?.origin === origin ? null : now.last,
      });
    },
    open: (last) => change({ last }),
  };
}

/** Neither was kept before 0.3.0. */
function readMark(value: unknown): EnvironmentMark {
  const { label, pinned } = (value ?? {}) as Record<string, unknown>;
  return { label: readLabel(label) ?? null, pinned: pinned === true };
}

function read(path: string): Kept {
  let kept: unknown;
  try {
    kept = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { servers: [], last: null, machine: NO_MARK };
  }
  const { servers, last, machine } = (
    typeof kept === "object" && kept !== null ? kept : {}
  ) as Record<string, unknown>;
  const known = new Set<string>();
  const place = readRemotePlace(last);
  return {
    // One that makes no sense takes no other with it.
    servers: (Array.isArray(servers) ? servers : []).slice(0, MAX_SERVERS).flatMap((one) => {
      const { origin, projects, seen } = (one ?? {}) as Record<string, unknown>;
      if (!isServerOrigin(origin) || !URL.canParse(origin) || known.has(origin)) return [];
      known.add(origin);
      const when = typeof seen === "string" && !Number.isNaN(Date.parse(seen)) ? { seen } : {};
      const mark = readMark(one);
      return [{ origin, projects: readServerProjects(projects) ?? [], ...when, ...mark }];
    }),
    machine: readMark(machine),
    last: place !== undefined && URL.canParse(place.origin) ? place : null,
  };
}
