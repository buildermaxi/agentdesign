import type { RemotePlace } from "@opendesign/core";
import type { KeptServer, PlacesStore } from "../src/places-store.ts";

/** Nothing the person chose of an environment. */
export const NO_MARK = { label: null, pinned: false } as const;

/** The servers of the person, in memory. */
export function fakeStore(
  first: readonly Pick<KeptServer, "origin" | "projects" | "seen">[],
): PlacesStore {
  let servers: KeptServer[] = first.map((server) => ({ ...server, ...NO_MARK }));
  let last: RemotePlace | null = null;
  let machine: PlacesStore["machine"] = NO_MARK;
  return {
    get servers() {
      return servers;
    },
    get last() {
      return last;
    },
    get machine() {
      return machine;
    },
    keep(server) {
      const at = servers.findIndex(({ origin }) => origin === server.origin);
      const former = servers[at] ?? NO_MARK;
      const kept = { ...former, ...server };
      servers = at < 0 ? [...servers, kept] : servers.with(at, kept);
    },
    mark(origin, mark) {
      if (origin === null) machine = mark;
      servers = servers.map((one) => (one.origin === origin ? { ...one, ...mark } : one));
    },
    remove: (origin) => void (servers = servers.filter((one) => one.origin !== origin)),
    open: (place) => void (last = place),
  };
}
