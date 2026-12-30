import { describe, expect, test } from "bun:test";
import { createNextPage, HOME_REST_MS } from "../src/next-page.ts";

/** Pages by number, the timers in hand. `log`: what was loaded and closed, in order. */
function setUp() {
  const log: string[] = [];
  const crashed = new Set<number>();
  const timers = new Map<number, () => void>();
  let last = 0;
  let lastTimer = 0;
  const next = createNextPage({
    load() {
      const id = ++last;
      log.push(`load ${id}`);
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
    next.homeShows(true);
    expect(log).toEqual([]);
    rest();
    expect(log).toEqual(["load 1"]);
    const done = next.prepare();
    expect(next.take().id).toBe(1);
    next.homeShows(false);
    done();
    rest();
    // One is not made for the tab after it until Home shows again.
    expect(log).toEqual(["load 1"]);
    next.homeShows(true);
    rest();
    expect(log).toEqual(["load 1", "load 2"]);
  });

  test("is one at most, however often Home shows", () => {
    const { next, log, rest } = setUp();
    next.homeShows(true);
    next.homeShows(true);
    rest();
    next.homeShows(true);
    rest();
    expect(log).toEqual(["load 1"]);
  });

  test("goes with Home when a tab that was open already shows", () => {
    const { next, log, rest } = setUp();
    next.homeShows(true);
    rest();
    next.homeShows(false);
    expect(log).toEqual(["load 1", "close 1"]);
  });

  test("is not made for a Home that only passes", () => {
    const { next, log, rest } = setUp();
    next.homeShows(true);
    next.homeShows(false);
    rest();
    expect(log).toEqual([]);
  });

  test("starts with the opening when none waits, and goes when that fails over a document", () => {
    const { next, log } = setUp();
    next.homeShows(false);
    const done = next.prepare();
    const other = next.prepare();
    expect(log).toEqual(["load 1"]);
    done();
    expect(log).toEqual(["load 1"]);
    other();
    expect(log).toEqual(["load 1", "close 1"]);
  });

  test("stays for the next try when an opening fails on Home", () => {
    const { next, log, rest } = setUp();
    next.homeShows(true);
    next.prepare()();
    rest();
    expect(log).toEqual(["load 1"]);
    expect(next.take().id).toBe(1);
  });

  test("an opening under way keeps it when another tab shows meanwhile", () => {
    const { next, log, rest } = setUp();
    next.homeShows(true);
    rest();
    const done = next.prepare();
    next.homeShows(false);
    expect(log).toEqual(["load 1"]);
    expect(next.take().id).toBe(1);
    done();
    expect(log).toEqual(["load 1"]);
  });

  test("a tab that nobody announced gets one: an agent opened its file", () => {
    const { next, log } = setUp();
    next.homeShows(false);
    expect(next.take().id).toBe(1);
    expect(log).toEqual(["load 1"]);
  });

  test("one whose process is gone is replaced, not given to a tab", () => {
    const { next, log, crashed, rest } = setUp();
    next.homeShows(true);
    rest();
    crashed.add(1);
    expect(next.take().id).toBe(2);
    expect(log).toEqual(["load 1", "close 1", "load 2"]);
  });

  test("closes with the window, and none is made after", () => {
    const { next, log, rest, timers } = setUp();
    next.homeShows(true);
    rest();
    next.close();
    expect(log).toEqual(["load 1", "close 1"]);
    next.homeShows(true);
    rest();
    expect(timers.size).toBe(0);
    expect(log).toEqual(["load 1", "close 1"]);
  });
});
