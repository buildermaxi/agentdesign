import { describe, expect, test } from "bun:test";
import { createWorkingMarks } from "../src/working.ts";
import { manualTimers } from "./helpers.ts";

function marks() {
  const clock = manualTimers();
  let changes = 0;
  const working = createWorkingMarks({
    ttlMs: 1000,
    timers: clock.timers,
    onChange: () => changes++,
  });
  return { clock, working, changes: () => changes };
}

describe("working marks", () => {
  test("an agent's marks replace its previous ones; null removes them", () => {
    const m = marks();
    m.working.set("claude", ["a", "b"]);
    m.working.set("codex", ["c"]);
    m.working.set("claude", ["d"]);
    expect(m.working.entries()).toEqual([
      ["claude", ["d"]],
      ["codex", ["c"]],
    ]);
    m.working.set("claude", null);
    expect(m.working.entries()).toEqual([["codex", ["c"]]]);
    expect(m.changes()).toBe(4);
    // Removing marks an agent does not have changes nothing.
    m.working.set("nobody", null);
    expect(m.changes()).toBe(4);
  });

  test("a mark expires after its lifetime with no write from its agent", () => {
    const m = marks();
    m.working.set("claude", ["a"]);
    m.clock.advance(999);
    expect(m.working.entries()).toHaveLength(1);
    m.clock.advance(1);
    expect(m.working.entries()).toEqual([]);
    expect(m.changes()).toBe(2);
    expect(m.clock.pending.size).toBe(0);
  });

  test("a write from the agent starts the lifetime again; another agent's does not", () => {
    const m = marks();
    m.working.set("claude", ["a"]);
    m.clock.advance(800);
    m.working.touch("claude");
    m.working.touch("codex");
    m.clock.advance(800);
    expect(m.working.entries()).toEqual([["claude", ["a"]]]);
    m.clock.advance(200);
    expect(m.working.entries()).toEqual([]);
  });

  test("a mark set again lives from then; a removed one leaves no timer", () => {
    const m = marks();
    m.working.set("claude", ["a"]);
    m.clock.advance(900);
    m.working.set("claude", ["b"]);
    m.clock.advance(900);
    expect(m.working.entries()).toEqual([["claude", ["b"]]]);
    m.working.set("claude", null);
    expect(m.clock.pending.size).toBe(0);
    m.working.set("x", ["a"]);
    m.working.destroy();
    expect(m.clock.pending.size).toBe(0);
    expect(m.working.entries()).toEqual([]);
  });
});
