import { describe, expect, test } from "bun:test";
import { createShownHistory, MAX_STEPS } from "../src/shown-history.ts";

/** A history of letters, those of `closed` being closed. */
function history(...shown: string[]) {
  const closed = new Set<string>();
  const of = createShownHistory<string>((step) => !closed.has(step));
  for (const step of shown) of.shows(step);
  return { ...of, close: (step: string) => void closed.add(step) };
}

describe("what the window showed", () => {
  test("there is nowhere to go at first, nor with one thing shown", () => {
    for (const h of [history(), history("home")]) {
      expect([h.next(-1), h.next(1), h.go(-1), h.go(1)]).toEqual([null, null, null, null]);
    }
  });

  test("Back goes one step at a time to what showed before, and Forward undoes it", () => {
    const h = history("home", "a", "settings", "b");
    expect([h.go(-1), h.go(-1), h.go(-1), h.go(-1)]).toEqual(["settings", "a", "home", null]);
    expect([h.go(1), h.go(1), h.go(1), h.go(1)]).toEqual(["a", "settings", "b", null]);
  });

  test("asking where it goes does not go there", () => {
    const h = history("a", "b");
    expect([h.next(-1), h.next(-1), h.next(1)]).toEqual(["a", "a", null]);
    expect(h.go(-1)).toBe("a");
    expect(h.next(1)).toBe("b");
  });

  test("showing what shows already adds nothing, and keeps what is forward", () => {
    const h = history("a", "b", "b", "b");
    expect(h.go(-1)).toBe("a");
    // The window says that it shows what Back asked for.
    h.shows("a");
    expect([h.next(-1), h.next(1)]).toEqual([null, "b"]);
  });

  test("going somewhere new after a Back drops what was forward", () => {
    const h = history("a", "b", "c");
    h.go(-1);
    h.shows("d");
    expect(h.next(1)).toBe(null);
    expect([h.go(-1), h.go(-1), h.go(-1)]).toEqual(["b", "a", null]);
  });

  test("even when it is what was forward, gone to by another way", () => {
    const h = history("a", "b", "c");
    h.go(-1);
    h.go(-1);
    h.shows("b");
    expect(h.next(1)).toBe(null);
  });

  test("a closed one is skipped, both ways", () => {
    const h = history("a", "b", "c", "d");
    h.close("c");
    expect(h.go(-1)).toBe("b");
    expect(h.go(1)).toBe("d");
    h.close("a");
    h.close("b");
    expect(h.next(-1)).toBe(null);
  });

  test("so is what shows already, around one that was closed", () => {
    const h = history("home", "a", "b", "a");
    h.close("b");
    expect(h.go(-1)).toBe("home");
    expect(h.go(1)).toBe("a");
    expect(h.next(1)).toBe(null);
  });

  test("the one that shows is closed: Back goes to the one before what shows in its place", () => {
    const h = history("a", "b", "c");
    h.close("c");
    h.shows("b");
    expect(h.go(-1)).toBe("a");
    expect(h.go(1)).toBe("b");
  });

  test("it keeps no more than so many steps, the latest", () => {
    const h = history(...Array.from({ length: MAX_STEPS + 20 }, (_, i) => `${i}`));
    let last: string | null = null;
    let count = 0;
    for (let step = h.go(-1); step !== null; step = h.go(-1)) {
      last = step;
      count++;
    }
    expect([count, last]).toEqual([MAX_STEPS - 1, "20"]);
  });
});
