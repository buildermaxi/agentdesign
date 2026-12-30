import type { MainMessage } from "@opendesign/core";

/** What a page is told again each time it loads: the last of each type. */
type Lasting = Extract<
  MainMessage,
  {
    type:
      | "document"
      | "in-front"
      | "notice"
      | "connection"
      | "fonts"
      | "unavailable"
      | "sign-in"
      | "account"
      | "settings"
      | "places";
  }
>;

/** What would go with a page: why, and the name of the last change that only the page has. */
export type Loss = { message: string; last: string | null };

/**
 * What the main process says to a page of the renderer, which may still be loading, or load again
 * after a crash.
 */
export type PageChannel = {
  /** Said to a page that is there; dropped for one that is not. */
  send(message: MainMessage): void;
  /** Said now, and again each time the page loads. */
  tell(message: Lasting): void;
  /** Shows `message` in the page's status bar, once it is there. */
  report(message: string): void;
  /** Takes a message reported away, unless the page shows another one since. */
  withdraw(message: string): void;
  /**
   * Ends what the person is doing in the page and holds it until `release`. Gives what of it would
   * go with the page, or `null`: what a page that is not there held is gone already.
   */
  settle(): Promise<Loss | null>;
  release(): void;
  /** The page is up: it says so once each time it loads. */
  ready(): void;
  /** Its answer to a `settle`. */
  settled(id: number, lost: Loss | null): void;
  /** The page went, or is loaded again: nothing asked of it will be answered. */
  gone(): void;
};

/** How long a page may take to settle: longer than it waits itself for the server. */
export const SETTLE_TIMEOUT_MS = 10_000;

export function createPageChannel(
  /** False when there is no page to send to. */
  post: (message: MainMessage) => boolean,
  { timeoutMs = SETTLE_TIMEOUT_MS }: { timeoutMs?: number } = {},
): PageChannel {
  const lasting = new Map<Lasting["type"], Lasting>();
  const settling = new Map<number, (lost: Loss | null) => void>();
  let isReady = false;
  let waiting: string | null = null;
  let lastId = 0;

  const send = (message: MainMessage) => {
    if (isReady) post(message);
  };
  function endAll(lost: Loss | null): void {
    // Each deletes itself as it ends.
    for (const end of settling.values()) end(lost);
  }

  return {
    send,
    tell(message) {
      lasting.set(message.type, message);
      send(message);
    },
    report(message) {
      if (isReady) send({ type: "status", message });
      else waiting = message;
    },
    withdraw(message) {
      send({ type: "status-gone", message });
      if (waiting === message) waiting = null;
    },
    settle() {
      if (!isReady) return Promise.resolve(null);
      const id = ++lastId;
      return new Promise((resolve) => {
        const silent = { message: "its window does not answer", last: null };
        const timer = setTimeout(() => settling.get(id)?.(silent), timeoutMs);
        settling.set(id, (lost) => {
          clearTimeout(timer);
          settling.delete(id);
          resolve(lost);
        });
        if (!post({ type: "settle", id })) settling.get(id)?.(null);
      });
    },
    release: () => send({ type: "release" }),
    ready() {
      endAll(null);
      isReady = true;
      for (const message of lasting.values()) send(message);
      if (waiting !== null) send({ type: "status", message: waiting });
      waiting = null;
    },
    settled: (id, lost) => settling.get(id)?.(lost),
    gone() {
      isReady = false;
      endAll(null);
    },
  };
}
