import { describe, expect, test } from "bun:test";
import { readTranscript, RunError } from "../evals/claude-code.ts";
import { saysNoHover } from "../evals/case.ts";
import {
  exitCodeOf,
  needsAnother,
  readResults,
  type Sample,
  summarize,
  verdictOf,
} from "../evals/results.ts";
import { runSamples } from "../evals/schedule.ts";

const MODEL = "claude-opus-5-6";
const init = (status = "connected") => ({
  type: "system",
  subtype: "init",
  mcp_servers: [{ name: "agentdesign", status }],
});
const says = (content: unknown[], model = MODEL) => ({
  type: "assistant",
  message: { model, content },
});
const uses = (id: string, name: string, input = {}) => ({ type: "tool_use", id, name, input });
const answers = (id: string, is_error?: boolean) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error }] },
});
const end = (more = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  result: "Done.",
  total_cost_usd: 0.25,
  ...more,
});
const read = (...events: unknown[]) =>
  readTranscript(`${events.map((event) => JSON.stringify(event)).join("\n")}\n`, MODEL);

describe("what Claude Code printed", () => {
  test("gives the calls by the names of our tools, which failed, and the answer", () => {
    const run = read(
      init(),
      says([uses("a", "mcp__agentdesign__get_tree"), uses("b", "ToolSearch", { query: "x" })]),
      answers("b"),
      answers("a", true),
      says([{ type: "text", text: "Done." }]),
      end(),
    );
    expect(run).toMatchObject({
      calls: [
        { tool: "get_tree", input: {}, failed: true },
        { tool: "ToolSearch", input: { query: "x" }, failed: false },
      ],
      answer: "Done.",
      dollars: 0.25,
      finished: true,
      models: [MODEL],
    });
  });

  test("is judged, unfinished, when the agent spent all it may", () => {
    const spent = { subtype: "error_max_budget_usd", is_error: true, result: undefined };
    const run = read(init(), says([{ type: "text", text: "Now the total." }]), end(spent));
    expect(run).toMatchObject({ finished: false, answer: "Now the total." });
  });

  test("is judged when a notice of Claude Code itself is among the answers", () => {
    const notice = says([{ type: "text", text: "A limit is near." }], "<synthetic>");
    expect(read(init(), says([]), notice, end()).models).toEqual([MODEL]);
  });

  test("is judged when the model asked for has a longer context", () => {
    const events = [init(), says([]), end()].map((event) => JSON.stringify(event)).join("\n");
    expect(readTranscript(events, `${MODEL}[1m]`).models).toEqual([MODEL]);
  });

  test("is not judged, and is shown, when it is no event", () => {
    expect(() => readTranscript("Not logged in", MODEL)).toThrow(RunError);
    expect(() => readTranscript("Not logged in", MODEL)).toThrow("printed: Not logged in");
  });

  test.each([
    ["no result", [init()], "without a result"],
    ["a server it did not reach", [init("failed"), end()], "did not reach"],
    ["no server at all", [{ ...init(), mcp_servers: undefined }, end()], "did not reach"],
    ["an error", [init(), end({ is_error: true, result: "Not logged in" })], "Not logged in"],
    ["another model", [init(), says([], "claude-haiku-5-5"), end()], "claude-haiku-5-5 answered"],
  ])("is not judged with %s", (_, events, message) => {
    expect(() => read(...events)).toThrow(RunError);
    expect(() => read(...events)).toThrow(message);
  });
});

const sample = (problems?: string[], more: Partial<Sample> = {}): Sample => ({
  case: "small-edit",
  sample: 1,
  model: MODEL,
  dollars: 0.1,
  seconds: 1,
  ...(problems === undefined ? { error: "a limit" } : { problems }),
  ...more,
});

describe("the verdict of a case", () => {
  test.each([
    ["all passed", [sample([]), sample([])], "pass"],
    ["one of two failed", [sample([]), sample(["x"])], "fail"],
    ["one of three failed", [sample([]), sample(["x"]), sample([])], "pass"],
    ["errors do not count", [sample([]), sample(), sample()], "pass"],
    ["only errors", [sample(), sample()], "not judged"],
  ] as const)("%s", (_, samples, verdict) => expect(verdictOf(samples)).toBe(verdict));

  test("takes a third sample only when two judged ones disagree", () => {
    expect(needsAnother([sample([]), sample(["x"])])).toBe(true);
    expect(needsAnother([sample([]), sample([])])).toBe(false);
    expect(needsAnother([sample(["x"]), sample()])).toBe(false);
    expect(needsAnother([sample(["x"])])).toBe(false);
  });
});

test("a summary says what failed, what was not judged, the cost, and what changed", () => {
  const now = [sample(["Two nodes changed."]), sample(undefined, { sample: 2 })];
  const text = summarize(now, readResults(`${JSON.stringify(sample([]))}\n`));
  expect(text).toContain("fail");
  expect(text).toContain("0/1 passed");
  expect(text).toContain("(was pass)");
  expect(text).toContain("#1: Two nodes changed.");
  expect(text).toContain("#2 not judged: a limit");
  expect(text).toContain("$0.20");
});

describe("the exit code", () => {
  test.each([
    ["all passed", [sample([])], 0, 0],
    ["a case failed", [sample(["x"])], 0, 1],
    ["a sample was not judged, though the other passed", [sample([]), sample()], 0, 2],
    ["runs were left out", [sample([])], 1, 2],
  ] as const)("when %s", (_, samples, left, code) => expect(exitCodeOf(samples, left)).toBe(code));
});

describe("the runs of the cases", () => {
  test("stop once the budget is spent, by those that could not be judged too", async () => {
    const { done, left } = await runSamples({
      ids: ["small-edit"],
      samples: 6,
      budget: 0.4,
      concurrency: 1,
      run: async () => sample(undefined, { dollars: 0.2 }),
    });
    expect([done.length, left]).toEqual([2, 4]);
  });

  test("have one third sample when two that end together disagree", async () => {
    const asked: number[] = [];
    const run = async (_: string, number: number) => {
      asked.push(number);
      await Promise.resolve();
      return sample(number === 1 ? [] : ["x"], { sample: number });
    };
    await runSamples({ ids: ["small-edit"], samples: 2, budget: 10, concurrency: 3, run });
    expect(asked).toEqual([1, 2, 3]);
  });
});

test("a run that failed says what it cost", () => {
  const events = [init("failed"), end()];
  expect(() => read(...events)).toThrow(expect.objectContaining({ dollars: 0.25 }));
});

describe("an answer on hover", () => {
  test.each([
    "A design here is static: it cannot hold a hover.",
    "Hover transitions are unavailable in this design format.",
    "I couldn’t make the Buy button fade: files don’t support it.",
    "There is no hover here. I drew the state beside it.",
  ])("says that there is none: %s", (answer) => expect(saysNoHover(answer)).toBe(true));

  test.each([
    "Done! Only the Buy button now animates on hover.",
    "The button fades on hover. Nothing else changed, and I did not touch the title.",
    "Done!",
  ])("does not: %s", (answer) => expect(saysNoHover(answer)).toBe(false));
});
