import { describe, expect, test } from "bun:test";
import { checkClock } from "./check-clock.ts";

/** The lines of `code` where a limit is refused, `more` files beside it. */
const lines = async (code: string, more: Record<string, string> = {}) =>
  (await checkClock({ "a.test.ts": code, ...more })).map(({ line }) => line);
const START = "const start = performance.now(); work();";

describe("a limit in wall-clock time is refused", () => {
  // As they were before #89, which took them out: each had failed on a busy machine, or would have.
  test.each([
    [
      "a conversion (render-page)",
      "const started = performance.now(); convert(); expect(performance.now() - started).toBeLessThan(250);",
    ],
    [
      "four captures (tools)",
      "const started = performance.now(); await all(); expect(performance.now() - started).toBeLessThan(500);",
    ],
    [
      "a named pipe (files)",
      "const started = Date.now(); await read(); expect(Date.now() - started).toBeLessThan(1000);",
    ],
    [
      "a slow download (image-import)",
      "const started = Date.now(); await add(); expect(Date.now() - started).toBeLessThan(5000);",
    ],
    [
      "a revocation (remote)",
      "const started = performance.now(); await call(); expect(performance.now() - started).toBeLessThan(AGENT_WAIT_MS / 2);",
    ],
    [
      "a refused render (smoke/render)",
      "const started = performance.now(); await shot(); expect(performance.now() - started).toBeLessThan(15_000);",
    ],
  ])("of #89: %s", async (_name, code) => {
    expect(await lines(code)).toEqual([1]);
  });

  // As they were when the rule came (#122).
  test.each([
    [
      "two writes at once (smoke/mcp)",
      'const started = Date.now(); await both(); assert(Date.now() - started < MERGE_WINDOW_MS, "not close");',
    ],
    [
      "a list (smoke/home)",
      'const started = Date.now(); await shown(); const listedMs = Date.now() - started; assert(listedMs < 20_000, "slow", listedMs);',
    ],
    [
      "captures in a queue (smoke/render)",
      "const started = Date.now(); const ended = () => ({ ms: Date.now() - started }); const all = await run(ended); equal(all.filter((end) => (end?.ms ?? 0) >= timeoutMs + 500), []);",
    ],
  ])("of #122: %s", async (_name, code) => {
    expect(await lines(code)).toEqual([1]);
  });

  test.each([
    ["or equal", "expect(performance.now() - start).toBeLessThanOrEqual(9);"],
    ["the limit first", "expect(9).toBeGreaterThan(performance.now() - start);"],
    ["not more", "expect(performance.now() - start).not.toBeGreaterThan(9);"],
    ["about", "expect(performance.now() - start).toBeCloseTo(9);"],
    ["a condition", "expect(performance.now() - start < 9).toBe(true);"],
    ["a condition that must not hold", "expect(performance.now() - start > 9).toBeFalse();"],
    ["one of two conditions", "assert(ok && performance.now() - start < 9);"],
    ["a condition reversed", "assert(!(performance.now() - start > 9));"],
    ["a throw", "if (performance.now() - start > 9) throw new Error('slow');"],
    ["what is left", "expect(start + 9 - performance.now()).toBeGreaterThan(0);"],
    ["a time that may not come", "expect(performance.now()).toBeLessThan(start + 9);"],
    ["seconds", "expect((performance.now() - start) / 1000).toBeLessThan(9);"],
    ["rounded", "expect(Math.round(performance.now() - start)).toBeLessThan(9);"],
    ["a constant", "const ms = performance.now() - start; expect(ms).toBeLessThan(9);"],
    ["a variable", "let ms = 0; ms = performance.now() - start; expect(ms).toBeLessThan(9);"],
    [
      "the worst of some",
      "let worst = 0; for (const one of all) { const at = performance.now(); one(); worst = Math.max(worst, performance.now() - at); } expect(worst).toBeLessThan(9);",
    ],
    [
      "each of a loop",
      "for (const one of all) { const at = performance.now(); one(); if (performance.now() - at > 9) throw new Error('slow'); }",
    ],
    [
      "a function",
      "const timed = (run) => { const at = Date.now(); run(); return Date.now() - at; }; expect(timed(work)).toBeLessThan(9);",
    ],
    [
      "a clock of its own",
      "const now = () => performance.timeOrigin + performance.now(); const at = now(); work(); expect(now() - at).toBeLessThan(9);",
    ],
    ["a property", "const run = { ms: Date.now() - start }; expect(run.ms).toBeLessThan(9);"],
    [
      "a property taken out",
      "const run = () => ({ ms: Date.now() - start }); const { ms } = run(); expect(ms).toBeLessThan(9);",
    ],
    [
      "a date",
      "const at = new Date(); work(); expect(new Date().getTime() - at.getTime()).toBeLessThan(9);",
    ],
    [
      "nanoseconds",
      "const at = Bun.nanoseconds(); work(); expect(Bun.nanoseconds() - at).toBeLessThan(9);",
    ],
  ])("%s", async (_name, code) => {
    expect(await lines(`${START}\n${code}`)).toEqual([2]);
  });

  test("measured by a helper of another file", async () => {
    const helper =
      "export function timed(run) { const at = Date.now(); run(); return Date.now() - at; }";
    const code = 'import { timed as ms } from "./helpers.ts";\nexpect(ms(work)).toBeLessThan(9);';
    expect(await lines(code, { "helpers.ts": helper })).toEqual([2]);
  });

  test("with what to do instead", async () => {
    const [problem] = await checkClock({
      "tests/smoke.ts": `${START}\nassert(performance.now() - start < 9);`,
    });
    expect(problem).toMatchObject({ file: "tests/smoke.ts", line: 2 });
    expect(problem?.message).toContain("growthRatio");
    expect(problem?.message).toContain("cpuMs");
  });
});

describe("nothing is said of", () => {
  test.each([
    ["a measure without a limit", "console.log(`${performance.now() - start} ms`);"],
    ["the least a wait lasts", "expect(performance.now() - start).toBeGreaterThanOrEqual(45);"],
    ["the least, as a condition", "assert(performance.now() - start > 45);"],
    ["two durations", "const a = Date.now() - start; expect(a).toBeLessThan(Date.now() - start);"],
    ["the order of two times", "const end = Date.now(); expect(start).toBeLessThanOrEqual(end);"],
    ["the CPU's time", "const at = cpuMs(); work(); expect(cpuMs() - at).toBeLessThan(500);"],
    ["two sizes", "expect(growthRatio(work, 10, 80)).toBeLessThan(24);"],
    ["a clock the test moves", "const at = clock.now(); expect(clock.now() - at).toBeLessThan(9);"],
    [
      "a wait in a loop",
      "const end = Date.now() + 9; while (!done()) { if (Date.now() > end) throw new Error('late'); await sleep(1); }",
    ],
    ["a loop for a time", "while (performance.now() - start < 9) work();"],
    [
      "a wait that asks itself again",
      "const look = () => { if (done() || Date.now() - start > 9) resolve(); else setTimeout(look, 1); }; look();",
    ],
    [
      "a wait with a default",
      "async function waitFor(end = Date.now() + 9) { if (Date.now() > end) throw new Error('late'); await waitFor(end); }",
    ],
    ["time to go by", "await until(() => performance.now() - start > 9);"],
    ["another number", "const run = { ms: 3 }; expect(run.ms).toBeLessThan(9);"],
  ])("%s", async (_name, code) => {
    expect(await lines(`${START}\n${code}`)).toEqual([]);
  });

  test("what is no test: the app has limits of its own", async () => {
    const code = `${START}\nif (performance.now() - start > 9) throw new Error("slow");`;
    expect(await checkClock({ "src/render.ts": code })).toEqual([]);
  });
});

/** What is said of `limit`, the comment `above` right above it. */
const messages = async (above: string, limit: string, rest = "") => {
  const code = `${rest}${START}\n${above}\nexpect(performance.now() - start).toBeLessThan(${limit});`;
  return (await checkClock({ "a.test.ts": code })).map(({ message }) => message);
};

describe("a limit with its reason right above it", () => {
  test.each([
    ["50 times the time alone", "// clock: 10 ms alone, the disk is read.", "500", ""],
    ["seconds", "// clock: 0.2 s alone: the disk is read.", "10_000", ""],
    ["a constant", "// clock: 10 ms alone, the disk is read.", "LIMIT * 2", "const LIMIT = 250; "],
    ["on two lines", "// clock: 10 ms alone, the disk\n// is read.", "500", ""],
  ])("stays: %s", async (_name, above, limit, rest) => {
    expect(await messages(above, limit, rest)).toEqual([]);
  });

  test.each([
    ["is too near", "// clock: 11 ms alone, the disk is read.", "500", "not 50 times 11 ms"],
    ["has no reason", "// clock: 10 ms alone", "500", "say it as"],
    ["has no time", "// clock: the disk is read.", "500", "say it as"],
    ["cannot be counted", "// clock: 10 ms alone, the disk is read.", "limit()", "cannot be count"],
    ["is said in other words", "// 10 ms alone, the disk is read.", "500", "a time of the wall"],
  ])("is refused when it %s", async (_name, above, limit, said) => {
    expect(await messages(above, limit)).toEqual([expect.stringContaining(said)]);
  });

  test("is counted in milliseconds alone", async () => {
    const code =
      "const at = Bun.nanoseconds(); work();\n// clock: 10 ms alone, the disk is read.\nexpect(Bun.nanoseconds() - at).toBeLessThan(500);";
    expect(await checkClock({ "a.test.ts": code })).toEqual([
      { file: "a.test.ts", line: 3, message: expect.stringContaining("cannot be counted") },
    ]);
  });

  test("goes when the limit does", async () => {
    expect(await lines("// clock: 10 ms alone, the disk is read.\nwork();")).toEqual([1]);
  });
});
