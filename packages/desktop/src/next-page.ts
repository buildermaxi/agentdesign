import type { Timers } from "@opendesign/core";

/** What a page of the renderer is here: `app.ts` makes them. */
type Loading = {
  /** Its process is gone, and nothing loads it again. */
  isCrashed(): boolean;
  destroy(): void;
};

/**
 * The page of the next tab, told no document yet. A page is a process of its own, which takes longer to
 * start than a small design to be read and drawn (#9): one waits while Home shows, where designs are
 * opened from. There is never more than one, and none stays behind a document, as each takes memory.
 */
export type NextPage<P> = {
  /**
   * A tab may open soon: its page loads meanwhile if none waits. The function given says that it did,
   * or will not.
   */
  prepare(): () => void;
  /** The page of a new tab, which is no longer the next one. */
  take(): P;
  /** What the window shows: Home, or a document. */
  homeShows(shows: boolean): void;
  /** The window is gone. */
  close(): void;
};

/** How long Home shows before a page is loaded for what is opened from it: Home itself comes first. */
export const HOME_REST_MS = 300;

export function createNextPage<P extends Loading>({
  load,
  timers,
}: {
  /** Makes a page, which starts to load. */
  load(): P;
  timers: Timers;
}): NextPage<P> {
  let next: P | null = null;
  /** The openings under way that may need it. */
  let opening = 0;
  let home = false;
  let closed = false;
  let rest: unknown;

  function drop(): void {
    next?.destroy();
    next = null;
  }

  /** The one that waits, or another: one that waited long may have lost its process. */
  function current(): P {
    if (next?.isCrashed() === true) drop();
    return (next ??= load());
  }

  function endRest(): void {
    timers.clearTimeout(rest);
    rest = undefined;
  }

  return {
    prepare() {
      opening++;
      current();
      return () => {
        if (--opening === 0 && !home) drop();
      };
    },
    take() {
      const page = current();
      next = null;
      return page;
    },
    homeShows(shows) {
      if (closed) return;
      home = shows;
      endRest();
      if (shows) rest = timers.setTimeout(() => void current(), HOME_REST_MS);
      else if (opening === 0) drop();
    },
    close() {
      closed = true;
      home = false;
      endRest();
      drop();
    },
  };
}
