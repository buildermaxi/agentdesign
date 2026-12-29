import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runEntry } from "./entry.ts";
import { chosenFixtures } from "./parity/fixtures.ts";

// What `bun run parity` and the others exit with, without Electron: `bun run parity` cannot tell that it
// would have failed (#73).

/** The first code the process ended with. */
let code: number | undefined;
const end = (given: number) => void (code ??= given);
const exit = (given?: number | string | null) => end(Number(given ?? 0)) as never;

/** Electron's `app`, as far as its end goes. */
class FakeApp extends EventEmitter {
  /** The last window closed: with no listener, Electron quits. */
  closeWindows(): void {
    if (!this.emit("window-all-closed")) this.quit();
  }
  quit(): void {
    this.exit(0);
  }
  exit(given: number): void {
    this.emit("quit");
    end(given);
  }
}

const spies: { mockRestore(): void }[] = [];
beforeEach(() => {
  code = undefined;
  spies.push(
    spyOn(process, "exit").mockImplementation(exit),
    spyOn(console, "error").mockImplementation(() => {}),
  );
});
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});

test.each([
  [true, 0],
  [false, 1],
])("a run that answers %p exits %i, its windows closed before", async (passed, expected) => {
  const app = new FakeApp();
  await runEntry(app, async () => {
    app.closeWindows();
    return passed;
  });
  expect(code).toBe(expected);
});

test("a run that throws fails, its windows closed or not", async () => {
  const app = new FakeApp();
  await runEntry(app, async () => {
    app.closeWindows();
    throw new Error("no answer");
  });
  expect(code).toBe(1);
});

test("an app that quits before the end of its run fails", async () => {
  const app = new FakeApp();
  await runEntry(app, async () => {
    app.quit();
    return true;
  });
  expect(code).toBe(1);
});

test("every entry of Electron ends through `runEntry`, and nowhere else", () => {
  const entries = [...new Bun.Glob("*/main.ts").scanSync(import.meta.dir)].toSorted();
  expect(entries).toEqual([
    "fixture/main.ts",
    "latency/main.ts",
    "parity/main.ts",
    "perf/main.ts",
    "smoke/main.ts",
  ]);
  for (const entry of entries) {
    const text = readFileSync(join(import.meta.dir, entry), "utf8");
    expect(text, entry).toContain("\nvoid runEntry(app, ");
    expect(text, entry).not.toMatch(/\b(?:app|process)\.(?:exit|quit)\(/);
  }
});

test("a parity run that has no fixture to compare is refused", () => {
  const fixture = { name: "one", width: 1, height: 1, html: "" };
  expect(chosenFixtures([fixture], undefined)).toEqual([fixture]);
  expect(chosenFixtures([fixture], "one")).toEqual([fixture]);
  expect(() => chosenFixtures([fixture], "two")).toThrow("No fixture is named two.");
  expect(() => chosenFixtures([], undefined)).toThrow("There is no fixture.");
});
