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
 * opened from. There is never more than one, and none stays behind a document, as each takes memory. It is
 * of one place (#108), whose origin it loads from: a tab of another never takes it.
 */
export type NextPage<P, K> = {
  /**
   * A tab of `place` may open soon: its page loads meanwhile if none waits. The function given says that
   * it did, or will not.
   */
  prepare(place: K): () => void;
  /** The page of a new tab of `place`, which is no longer the next one. */
  take(place: K): P;
  /** What the window shows: Home, listing `place`, or a document (`null`). */
  homeShows(place: K | null): void;
  /** The window is gone. */
  close(): void;
};

/** How long Home shows before a page is loaded for what is opened from it: Home itself comes first. */
export const HOME_REST_MS = 300;

export function createNextPage<P extends Loading, K>({
  load,
  timers,
}: {
  /** Makes a page of `place`, which starts to load. */
  load(place: K): P;
  timers: Timers;
}): NextPage<P, K> {
  let next: { page: P; place: K } | null = null;
  /** The openings under way that may need it. */
  let opening = 0;
  /** What Home lists, while it shows. */
  let home: K | null = null;
  let closed = false;
  let rest: unknown;

  function drop(): void {
    next?.page.destroy();
    next = null;
  }

  /** The one that waits, or another: it may be of another place, or have lost its process as it waited. */
  function current(place: K): P {
    if (next !== null && (next.place !== place || next.page.isCrashed())) drop();
    next ??= { page: load(place), place };
    return next.page;
  }

  function endRest(): void {
    timers.clearTimeout(rest);
    rest = undefined;
  }

  return {
    prepare(place) {
      opening++;
      current(place);
      return () => {
        if (--opening > 0) return;
        if (home === null) drop();
        else if (next !== null && next.place !== home) current(home);
      };
    },
    take(place) {
      const page = current(place);
      next = null;
      return page;
    },
    homeShows(place) {
      if (closed) return;
      home = place;
      endRest();
      if (place !== null) rest = timers.setTimeout(() => void current(place), HOME_REST_MS);
      if (opening === 0 && next !== null && next.place !== place) drop();
    },
    close() {
      closed = true;
      home = null;
      endRest();
      drop();
    },
  };
}
