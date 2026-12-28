// A network in memory between `createSyncClient` and the hub, on a clock the test moves: each
// message travels as text and takes `delay`. What a real one does to them is the test's to choose.

import {
  createSyncClient,
  parseSyncResource,
  type SyncClient,
  type SyncClientOptions,
  type SyncTransport,
  type Timers,
} from "@opendesign/core";
import type { SyncHub } from "../src/sync-hub.ts";

export type Clock = {
  readonly now: number;
  timers: Timers;
  /** Runs what is due within `ms`, and lets the promises settle after each. */
  pass(ms: number): Promise<void>;
};

/** Long enough for a call to go through the queue of a document, and its answer back. */
export async function settled(): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- each turn runs what the one before it left
  for (let i = 0; i < 4; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

export function createClock(): Clock {
  let now = 0;
  let order = 0;
  const due = new Map<number, { at: number; run: () => void }>();
  return {
    get now() {
      return now;
    },
    timers: {
      setTimeout(run, ms) {
        due.set(++order, { at: now + ms, run });
        return order;
      },
      clearTimeout: (timer) => void due.delete(timer as number),
    },
    async pass(ms) {
      const until = now + ms;
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- in the order of the clock
        await settled();
        const [next] = [...due].toSorted(([a, x], [b, y]) => x.at - y.at || a - b);
        if (next === undefined || next[1].at > until) break;
        due.delete(next[0]);
        now = Math.max(now, next[1].at);
        next[1].run();
      }
      now = until;
    },
  };
}

export type Direction = "toHost" | "toView";

export type Network = {
  transport: SyncTransport;
  /** The hub answering now: another after a restart. */
  hub: SyncHub;
  delay: number;
  /** What arrives in place of a message: itself by default, none when lost, several when repeated. */
  meddle: (direction: Direction, text: string) => { text: string; late?: number }[];
  /** Answers a GET, by default from the hub. */
  get: SyncTransport["get"];
  /** Loses what is on its way, and tells both ends. */
  cut(): void;
  /** While false, no link can be made. */
  up: boolean;
  /** Every message that left, in order. */
  readonly log: { direction: Direction; message: Record<string, unknown> }[];
};

export function createNetwork(hub: SyncHub, clock: Clock): Network {
  const links = new Set<{ cut(): void }>();
  const { timers } = clock;
  const network: Network = {
    hub,
    delay: 5,
    up: true,
    meddle: (_direction, text) => [{ text }],
    log: [],
    cut() {
      for (const link of links) link.cut();
    },
    get: async (path) => {
      await new Promise<void>((resolve) => void timers.setTimeout(resolve, network.delay));
      const asked = parseSyncResource(path);
      const found = asked === undefined ? undefined : network.hub.documentFor(asked);
      if (found?.ok !== true) return { status: 409, body: "" };
      const { document } = found;
      const { environmentId: environment, documentId, generation } = document;
      const body = {
        environment,
        document: documentId,
        generation,
        ...(await document.snapshot()),
      };
      // A text is long to send: the changes made after it was read come before it.
      await new Promise<void>((resolve) => void timers.setTimeout(resolve, 4 * network.delay));
      return { status: 200, body: JSON.stringify(body) };
    },
    transport: {
      open(events) {
        let open = true;
        let connection: ReturnType<SyncHub["connect"]> | null = null;
        const link = {
          cut() {
            if (!open) return;
            open = false;
            links.delete(link);
            connection?.closed();
            timers.setTimeout(() => events.closed(), 0);
          },
        };
        /** Sends on, late by `delay`, whatever `meddle` makes of it. */
        function carry(direction: Direction, text: string, arrive: (text: string) => void): void {
          if (!open) return;
          network.log.push({ direction, message: JSON.parse(text) as Record<string, unknown> });
          for (const { text: made, late = 0 } of network.meddle(direction, text)) {
            timers.setTimeout(() => {
              if (open) arrive(made);
            }, network.delay + late);
          }
        }
        timers.setTimeout(() => {
          if (!network.up) return link.cut();
          if (!open) return;
          connection = network.hub.connect({
            send: (message) => carry("toView", JSON.stringify(message), events.received),
            // After what was sent.
            close: () => timers.setTimeout(link.cut, network.delay),
          });
          events.opened();
        }, network.delay);
        links.add(link);
        return {
          send: (text) => carry("toHost", text, (made) => connection?.receive(made)),
          close: link.cut,
        };
      },
      get: (path) => network.get(path),
    },
  };
  return network;
}

export function connectView(
  network: Network,
  clock: Clock,
  options: Omit<SyncClientOptions, "transport" | "timers">,
): SyncClient {
  return createSyncClient({
    features: ["write", "presence"],
    ...options,
    transport: network.transport,
    timers: clock.timers,
  });
}
