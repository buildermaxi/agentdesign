import { AGENT_WAIT_MS, RESERVATION_MS, type Timers } from "@opendesign/core";

/**
 * The hold a person's gesture has on a document (#267): from its first move until it is committed or
 * cancelled, agents' writes wait, so that nothing they do comes in the middle of it. Never for long:
 * the hold ends by itself unless its view goes on saying that the gesture does, and a write that
 * waited `AGENT_WAIT_MS` is given up. Reads never wait: a gesture is not in the document yet.
 */
export type Reservation = {
  readonly held: boolean;
  /** How many writes wait. */
  readonly waiting: number;
  /** Gesture `n` of `view` begins or goes on. It takes the place of any other. */
  hold(view: string, n: number): void;
  /** Gesture `n` of `view`, or whichever it has, is over: the writes that waited go, in order. */
  end(view: string, n?: number): void;
  /** Lets every write go: the document is closed, which answers them. */
  clear(): void;
  /**
   * Runs `write` once nothing holds the document, in the order the writes were asked. `write`
   * queues its work, and calls `begin` when its turn comes. With `false` it does nothing and gives
   * `HELD`: a gesture began meanwhile, and it waits again, in its former place, or it is too late.
   * `null` when it could not begin within `AGENT_WAIT_MS` of the first time it had to wait, the
   * queue included: it then never did anything, and never will.
   */
  whenFree<T>(write: (begin: () => boolean) => Promise<T | typeof HELD>): Promise<T | null>;
};

export const HELD = Symbol("held");

/** A write that waits. `order`: when it was asked, among all. */
type Waiting = { order: number; go(): void };

export function createReservation(timers: Timers): Reservation {
  let holder: { view: string; n: number; timer: unknown } | null = null;
  let waiting: Waiting[] = [];
  let asked = 0;

  function release(): void {
    if (holder === null) return;
    timers.clearTimeout(holder.timer);
    holder = null;
    const free = waiting;
    waiting = [];
    // They go on in this order, and each queues its work as it does.
    for (const { go } of free) go();
  }

  return {
    get held() {
      return holder !== null;
    },
    get waiting() {
      return waiting.length;
    },
    hold(view, n) {
      if (holder !== null) timers.clearTimeout(holder.timer);
      holder = { view, n, timer: timers.setTimeout(release, RESERVATION_MS) };
    },
    end(view, n) {
      if (holder?.view === view && (n === undefined || holder.n === n)) release();
    },
    clear: release,
    async whenFree<T>(write: (begin: () => boolean) => Promise<T | typeof HELD>) {
      const order = ++asked;
      /** Began: it takes the time it takes. */
      let begun = false;
      /** Too late to begin. */
      let over = false;
      let own: Waiting | null = null;
      let timer: unknown = null;
      const late = Promise.withResolvers<null>();
      function giveUp(): void {
        if (begun) return;
        over = true;
        waiting = waiting.filter((each) => each !== own);
        own?.go();
        late.resolve(null);
      }
      const wait = () =>
        new Promise<void>((resolve) => {
          own = {
            order,
            go() {
              own = null;
              resolve();
            },
          };
          const index = waiting.findIndex((each) => each.order > order);
          waiting.splice(index < 0 ? waiting.length : index, 0, own);
          timer ??= timers.setTimeout(giveUp, AGENT_WAIT_MS);
        });
      function begin(): boolean {
        begun = !over && holder === null;
        return begun;
      }
      async function attempt(): Promise<T | null> {
        for (;;) {
          // oxlint-disable-next-line no-await-in-loop -- a gesture may begin again each time
          if (holder !== null) await wait();
          if (over) return null;
          // oxlint-disable-next-line no-await-in-loop -- a gesture may begin again each time
          const result = await write(begin);
          if (result !== HELD) return result;
        }
      }
      try {
        // Given up in the queue, it is answered at once, not when its turn comes.
        return await Promise.race([attempt(), late.promise]);
      } finally {
        if (timer !== null) timers.clearTimeout(timer);
      }
    },
  };
}
