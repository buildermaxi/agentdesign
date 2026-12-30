import { describe, expect, test } from "bun:test";
import { createNextPage, HOME_REST_MS } from "../src/next-page.ts";

/** Pages by number, the timers in hand. `log`: what was loaded and closed, in order; of `here` unless said. */
function setUp() {
  const log: string[] = [];
  const crashed = new Set<number>();
  const timers = new Map<number, () => void>();
  let last = 0;
  let lastTimer = 0;
  const next = createNextPage({
    load(place: string) {
      const id = ++last;
      log.push(place === "here" ? `load ${id}` : `load ${id} of ${place}`);
      return {
        id,
        isCrashed: () => crashed.has(id),
        destroy: () => void log.push(`close ${id}`),
      };
    },
    timers: {
      setTimeout(run, ms) {
        expect(ms).toBe(HOME_REST_MS);
        timers.set(++lastTimer, run);
        return lastTimer;
      },
      clearTimeout: (timer) => void timers.delete(timer as number),
    },
  });
  /** The time Home rests is over. */
  const rest = () => {
    const due = [...timers.values()];
    timers.clear();
    for (const run of due) run();
  };
  return { next, log, crashed, rest, timers };
}

describe("the page of the next tab", () => {
  test("waits once Home rests, and is the one the next tab takes", () => {
    const { next, log, rest } = setUp();
    next.homeShows("here");
    expect(log).toEqual([]);
    rest();
    expect(log).toEqual(["load 1"]);
    const done = next.prepare("here");
    expect(next.take("here").id).toBe(1);
    next.homeShows(null);
    done();
    rest();
    // One is not made for the tab after it until Home shows again.
    expect(log).toEqual(["load 1"]);
    next.homeShows("here");
    rest();
    expect(log).toEqual(["load 1", "load 2"]);
  });

  test("is one at most, however often Home shows", () => {
    const { next, log, rest } = setUp();
    next.homeShows("here");
    next.homeShows("here");
    rest();
    next.homeShows("here");
    rest();
    expect(log).toEqual(["load 1"]);
  });

  test("goes with Home when a tab that was open already shows", () => {
    const { next, log, rest } = setUp();
    next.homeShows("here");
    rest();
    next.homeShows(null);
    expect(log).toEqual(["load 1", "close 1"]);
  });

  test("is not made for a Home that only passes", () => {
    const { next, log, rest } = setUp();
    next.homeShows("here");
    next.homeShows(null);
    rest();
    expect(log).toEqual([]);
  });

  test("starts with the opening when none waits, and goes when that fails over a document", () => {
    const { next, log } = setUp();
    next.homeShows(null);
    const done = next.prepare("here");
    const other = next.prepare("here");
    expect(log).toEqual(["load 1"]);
    done();
    expect(log).toEqual(["load 1"]);
    other();
    expect(log).toEqual(["load 1", "close 1"]);
  });

  test("stays for the next try when an opening fails on Home", () => {
    const { next, log, rest } = setUp();
    next.homeShows("here");
    next.prepare("here")();
    rest();
    expect(log).toEqual(["load 1"]);
    expect(next.take("here").id).toBe(1);
  });

  test("an opening under way keeps it when another tab shows meanwhile", () => {
    const { next, log, rest } = setUp();
    next.homeShows("here");
    rest();
    const done = next.prepare("here");
    next.homeShows(null);
    expect(log).toEqual(["load 1"]);
    expect(next.take("here").id).toBe(1);
    done();
    expect(log).toEqual(["load 1"]);
  });

  test("a tab that nobody announced gets one: an agent opened its file", () => {
    const { next, log } = setUp();
    next.homeShows(null);
    expect(next.take("here").id).toBe(1);
    expect(log).toEqual(["load 1"]);
  });

  test("one whose process is gone is replaced, not given to a tab", () => {
    const { next, log, crashed, rest } = setUp();
    next.homeShows("here");
    rest();
    crashed.add(1);
    expect(next.take("here").id).toBe(2);
    expect(log).toEqual(["load 1", "close 1", "load 2"]);
  });

  test("is never one of another place (#108)", () => {
    const { next, log, rest } = setUp();
    next.homeShows("here");
    rest();
    expect(next.take("shop").id).toBe(2);
    expect(log).toEqual(["load 1", "close 1", "load 2 of shop"]);
    // Home lists another: the one that waited is replaced.
    next.homeShows("here");
    rest();
    next.homeShows("shop");
    rest();
    expect(log.slice(3)).toEqual(["load 3", "close 3", "load 4 of shop"]);
    expect(next.take("shop").id).toBe(4);
  });

  test("an opening elsewhere that fails leaves Home the page of its own place", () => {
    const { next, log, rest } = setUp();
    next.homeShows("here");
    rest();
    next.prepare("shop")();
    expect(log).toEqual(["load 1", "close 1", "load 2 of shop", "close 2", "load 3"]);
    expect(next.take("here").id).toBe(3);
  });

  test("closes with the window, and none is made after", () => {
    const { next, log, rest, timers } = setUp();
    next.homeShows("here");
    rest();
    next.close();
    expect(log).toEqual(["load 1", "close 1"]);
    next.homeShows("here");
    rest();
    expect(timers.size).toBe(0);
    expect(log).toEqual(["load 1", "close 1"]);
  });
});
