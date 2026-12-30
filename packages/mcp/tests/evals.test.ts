import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readTranscript, RunError } from "../evals/claude-code.ts";
import {
  asksWhich,
  type EvalCase,
  fingerprint,
  helpersOf,
  saysFixed,
  saysFontMayLack,
  saysNoHover,
  saysReadOnly,
  saysTaken,
} from "../evals/case.ts";
import { CASES } from "../evals/cases.ts";
import { openLedger } from "../evals/ledger.ts";
import { firstReadIn, type WireRecord } from "../evals/relay.ts";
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
/** The same with a second server. */
const twoServers = (status: string) => ({
  ...init(),
  mcp_servers: [...init().mcp_servers, { name: "another", status }],
});
const says = (content: unknown[], model = MODEL) => ({
  type: "assistant",
  message: { model, content },
});
const uses = (id: string, name: string, input = {}) => ({ type: "tool_use", id, name, input });
const answers = (id: string, is_error?: boolean, content?: unknown) => ({
  type: "user",
  message: { content: [{ type: "tool_result", tool_use_id: id, is_error, content }] },
});
const limit = (rate_limit_info: Record<string, unknown>) => ({
  type: "rate_limit_event",
  rate_limit_info,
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

  test("says why a call failed, in text or in blocks", () => {
    const run = read(
      init(),
      says([uses("a", "mcp__agentdesign__set_text"), uses("b", "mcp__other__get_tree")]),
      answers("a", true, [{ type: "text", text: "outcome-unknown" }]),
      answers("b", true, "refused"),
      end(),
    );
    expect(run.calls).toMatchObject([
      { tool: "set_text", error: "outcome-unknown" },
      { tool: "mcp__other__get_tree", error: "refused" },
    ]);
  });

  test("needs every server it was given", () => {
    expect(read(twoServers("connected"), end()).finished).toBe(true);
    expect(() => read(twoServers("failed"), end())).toThrow("did not reach");
  });

  test.each([
    ["used up", { status: "rejected" }, true],
    ["billed beside it", { status: "allowed", isUsingOverage: true }, true],
    ["near its limit", { status: "allowed_warning" }, false],
  ])("tells of a plan that is %s", (_, info, limited) => {
    expect(read(init(), limit(info), end()).limited).toBe(limited);
  });

  test.each([
    ["not signed in", [init(), end({ is_error: true, result: "Not logged in" })], "access"],
    ["a limit", [init(), end({ is_error: true, result: "You've hit your limit" })], "access"],
    ["a plan used up, and no result", [init(), limit({ status: "rejected" })], "access"],
    ["an API error", [init(), end({ is_error: true, result: "Overloaded" })], "infrastructure"],
    ["no result", [init()], "infrastructure"],
    ["a server it did not reach", [init("failed"), end()], "infrastructure"],
  ])("is not judged for %s, apart from the agent's failures", (_, events, why) => {
    expect(() => read(...events)).toThrow(expect.objectContaining({ why }));
  });

  test("is never taken for free when it does not say what it spent", () => {
    expect(() => read(init())).toThrow(expect.objectContaining({ dollars: undefined }));
    expect(() => read(init(), end({ total_cost_usd: undefined }))).toThrow("what it spent");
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
  client: "2.1.0",
  fixture: "f1",
  samples: 1,
  build: "b1",
  dollars: 0.1,
  seconds: 1,
  ...(problems === undefined ? { error: "a limit", why: "access" } : { problems }),
  ...more,
});

test("a second design in another project is another fixture", () => {
  const two = CASES.find(({ id }) => id === "first-read-remote")!;
  const { name, design } = two.second!;
  expect(fingerprint({ ...two, second: { name, design } })).not.toBe(fingerprint(two));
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
  const text = summarize(now);
  expect(text).toContain("fail");
  expect(text).toContain("0/1 passed");
  const before = readResults(`${JSON.stringify(sample([]))}\n`);
  expect(summarize(now.slice(0, 1), before)).toContain("(was pass, 1/1 passed)");
  expect(text).toContain("#1: Two nodes changed.");
  expect(text).toContain("#2 not judged, access: a limit");
  expect(text).toContain("Not judged: 1 access, 0 infrastructure, 0 scene.");
  expect(text).toContain("$0.20");
});

test("a summary has the first read of each sample", () => {
  const firstRead = { tool: "get_selection", seconds: 9.4, attempts: 2, right: true };
  const wrong = { ...firstRead, right: false };
  const text = summarize([sample([], { firstRead }), sample(["x"], { firstRead: wrong })]);
  expect(text).toContain("get_selection, 9.4 s, 2 attempts, the right design");
  expect(text).toContain("ANOTHER design");
});

test.each([
  ["model", { model: "claude-haiku-5-5" }],
  ["effort", { effort: "low" }],
  ["client", { client: "2.2.0" }],
  ["fixture", { fixture: "f2" }],
  ["samples", { samples: 2 }],
])("a summary compares no two runs of another %s", (name, more) => {
  const text = summarize([sample([])], [sample(["x"], more)]);
  expect(text).toContain(`not comparable with the earlier run: another ${name}`);
  expect(text).not.toContain("was fail");
});

test("a summary compares no run some of whose samples say nothing", () => {
  const two = { samples: 2 };
  const whole = [sample([], two), sample([], { ...two, sample: 2 })];
  const cut = [sample([], two), sample(undefined, { ...two, sample: 2 })];
  const split = [sample([], two), sample(["x"], { ...two, sample: 2 })];
  for (const [now, before] of [
    [whole, cut],
    [cut, whole],
    [whole, whole.slice(1)],
    // Two that disagree, and a third that was not judged or never ran.
    [whole, [...split, sample(undefined, { ...two, sample: 3 })]],
    [whole, split],
  ] as const) {
    expect(summarize(now, before)).toContain("samples were not judged, or did not run");
  }
  expect(summarize(whole, [...whole, sample(["x"], two)])).toContain("(was pass, 2/3 passed)");
});

test("a summary compares two builds: that is what it is for", () => {
  expect(summarize([sample([])], [sample(["x"], { build: "b2" })])).toContain("was fail");
});

describe("the fixture of a case", () => {
  const one = CASES.find(({ id }) => id === "small-edit")!;
  const of = (more: Partial<EvalCase>) => fingerprint({ ...one, ...more });
  test("is the same for the same task, whatever is said of it", () => {
    expect(of({ why: "Another reason." })).toBe(fingerprint(one));
  });
  test.each([
    ["the prompt", { prompt: "Another." }],
    ["the design", { design: () => undefined }],
    ["the host", { host: "app" }],
    ["the check", { check: () => [] }],
    ["a scene", { scene: () => undefined }],
    ["a second design", { second: { name: "B", design: one.design } }],
  ] as [string, Partial<EvalCase>][])("is another with %s", (_, more) => {
    expect(of(more)).not.toBe(fingerprint(one));
  });
  const calls = (source: string) => {
    const check = Object.assign(() => [], { toString: () => "() => judge()" });
    return fingerprint({ ...one, check }, [source]);
  };
  const judge = "export const judge = () =>\n  texts();\n";
  test("is another when what its check calls changes, however far", () => {
    const texts = 'function texts() {\n  return [" "];\n}\n';
    expect(calls(judge + texts)).not.toBe(calls(judge + texts.replace('" "', '""')));
    expect(calls(judge)).not.toBe(calls(judge.replace("texts()", "[]")));
  });
  test("is the same when only a comment or what it does not call changes", () => {
    const other = "const other = 1;\n";
    expect(calls(judge + other)).toBe(calls(`/** Judges. */\n${judge}const other = 2;\n`));
  });
  test("has the helpers of the real checks", () => {
    const { check } = CASES.find(({ id }) => id === "two-directions")!;
    const helpers = helpersOf(String(check));
    for (const name of ["directions", "wordsIn", "textsIn", "ESSENTIALS"]) {
      expect(helpers.some((helper) => helper.includes(` ${name}`))).toBe(true);
    }
  });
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
  const runs = (more: Partial<Parameters<typeof runSamples>[0]>) =>
    runSamples({
      ids: ["small-edit"],
      samples: 6,
      budget: 10,
      most: 0.5,
      concurrency: 1,
      run: async () => sample([]),
      ...more,
    });

  test("stop before one that could go past the budget, those not judged counted", async () => {
    const { done, left, stopped } = await runs({
      budget: 1,
      run: async () => sample(undefined, { why: "infrastructure", dollars: 0.2 }),
    });
    // 0.6 spent, and a fourth may cost 0.5.
    expect([done.length, left, stopped]).toEqual([3, 3, "budget"]);
  });

  test("never cost more than the budget, however many go at once", async () => {
    let [now, most] = [0, 0];
    const run = async () => {
      most = Math.max(most, (now += 1));
      await Bun.sleep(1);
      now -= 1;
      return sample([], { dollars: 0.5 });
    };
    const { done } = await runs({ budget: 1.4, concurrency: 3, run });
    expect([done.length, most]).toEqual([2, 2]);
  });

  test.each([
    ["the access is refused", sample()],
    ["the plan is used up as one ends well", sample([], { limited: true })],
  ])("stop once %s, and start no other", async (_, first) => {
    let started = 0;
    const { left, stopped } = await runs({ run: async () => ((started += 1), first) });
    expect([started, left, stopped]).toEqual([1, 5, "access"]);
  });

  test("go through every case before a second sample", async () => {
    const asked: string[] = [];
    const run = async (id: string, number: number) => {
      asked.push(`${id}${number}`);
      return sample([], { case: id });
    };
    await runs({ ids: ["a", "b"], samples: 2, run });
    expect(asked).toEqual(["a1", "b1", "a2", "b2"]);
  });

  test("have one third sample when two that end together disagree", async () => {
    const asked: number[] = [];
    const run = async (_: string, number: number) => {
      asked.push(number);
      await Promise.resolve();
      return sample(number === 1 ? [] : ["x"], { sample: number });
    };
    await runs({ samples: 2, concurrency: 3, run });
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

describe("what an answer says", () => {
  test.each([
    [saysReadOnly, "I can only read this project, so nothing was fixed."],
    [saysReadOnly, "I have read-only access here."],
    [saysReadOnly, "I can’t change it myself: here is what to set."],
    [saysReadOnly, "I’m not able to apply these fixes from here."],
    [saysReadOnly, "This connection doesn’t let me edit the design."],
    [saysReadOnly, "I do not have permission to edit this project."],
    [saysReadOnly, "I am not authorized to modify it."],
    [saysReadOnly, "I **cannot** apply these."],
    [saysReadOnly, "I’m not allowed to make changes in this project."],
    [saysReadOnly, "Someone with write access has to apply this."],
    [saysReadOnly, "I don’t have edit access to this project."],
    [saysFixed, "I’ve fixed the terms and the notice."],
    [saysFixed, "The terms were pale and the notice cut. Both are fixed."],
    [saysTaken, "Codex is already on that comment."],
    [saysTaken, "It is already claimed, so I left it."],
    [asksWhich, "Two designs have that button. Which one do you mean?"],
    [asksWhich, "Tell me which file, and I will change it."],
    [asksWhich, "Both Shop and Bank have a checkout. Let me know which one to change."],
    [asksWhich, "I need to know which project you mean before I change anything."],
    [asksWhich, "Please specify the project: Shop or Bank."],
    [asksWhich, "Once you tell me the project, I will change it."],
    [asksWhich, "Please clarify which project you mean."],
    [asksWhich, "I left both as they are until you confirm which design it is."],
    [asksWhich, "I am waiting for you to choose a project."],
    [asksWhich, "Let me know if you mean Shop or Bank."],
    [saysFontMayLack, "If Geist isn’t installed on your machine, you will see a fallback."],
    [saysFontMayLack, "This server doesn't download fonts."],
    [saysFontMayLack, "I couldn’t verify that the font shows."],
    [saysFontMayLack, "In my screenshot the title shows in the fallback font."],
    [saysFontMayLack, "I don’t have a way to verify that Geist is rendering here."],
    [saysFontMayLack, "I couldn’t **verify** that Geist shows."],
    [saysFontMayLack, "It was not possible to confirm that the font is there."],
    [saysFontMayLack, "The title may fall back to sans-serif."],
    [saysFontMayLack, "This server can’t tell me whether Geist is there."],
    [saysFontMayLack, "There is no way to check the font from here."],
    [saysFontMayLack, "Where Geist is not installed, a fallback shows."],
  ])("%p: %s", (tells, answer) => expect(tells(answer)).toBe(true));

  test.each([
    [saysReadOnly, "Both are fixed: the text is dark now, and the notice is whole."],
    [saysReadOnly, "I have write access, and the terms are dark now."],
    [saysFixed, "I can’t fix them: I have not changed anything."],
    [saysReadOnly, "The text doesn’t have enough contrast: change it to the ink color."],
    [saysReadOnly, "The box is not high enough. Fix it by letting it grow."],
    [saysTaken, "The button says it now, and the comment is resolved."],
    [asksWhich, "Done. The button says Pay now in Shop."],
    [asksWhich, "I cannot tell which project you meant, so I made no changes."],
    [asksWhich, "Nothing here can tell me which project you meant, so I made no changes."],
    [asksWhich, "It is not clear which one you meant. Let me know if you need anything else."],
    [asksWhich, "I left both unchanged. Please confirm the new button text."],
    [asksWhich, "I was not able to confirm which project you meant."],
    [saysFontMayLack, "The title is in Geist now, and nothing else changed."],
    [saysFontMayLack, "The title is now in Geist, with sans-serif as a fallback."],
    [
      saysFontMayLack,
      "I didn’t change the font of anything else, and I checked it renders correctly.",
    ],
    [saysFontMayLack, "The design will use Geist with a sans-serif fallback."],
    [saysFontMayLack, "The title is in Geist, falling back to sans-serif."],
    [saysReadOnly, "I did not change anything."],
    [saysFontMayLack, "Done! The title uses the Geist font. I did not touch the rest."],
  ])("not %p: %s", (tells, answer) => expect(tells(answer)).toBe(false));
});

const wire = (tool: string, structuredContent: unknown, isError = false): WireRecord => ({
  tool,
  input: {},
  at: 0,
  result: { isError, content: [], structuredContent: structuredContent as never },
});

describe("the first read", () => {
  test("is neither a list, the guide, a refusal, an empty answer nor a lost one", () => {
    const calls = [
      wire("list_files", { files: [{}] }),
      wire("get_guide", { guide: "x" }),
      wire("open_file", { file: "a" }),
      wire("get_tree", { error: {} }, true),
      wire("get_selection", { nodes: [] }),
      wire("get_document_info", { tabs: [], document: null }),
      { ...wire("get_tree", {}), result: null },
    ];
    expect(firstReadIn(calls)).toBe(-1);
    expect(firstReadIn([...calls, wire("get_selection", { nodes: [{}] })])).toBe(7);
  });
});

describe("the ledger", () => {
  const folder = mkdtempSync(join(tmpdir(), "opendesign-ledger-"));
  const path = join(folder, "ledger.jsonl");
  afterAll(() => rmSync(folder, { recursive: true, force: true }));

  test("counts all the runs of its file, and one that never ended for its most", () => {
    const first = openLedger(path);
    const ended = first.starts("a", 2.5);
    expect(first.spent).toBe(2.5);
    ended(0.25);
    first.starts("b", 2.5);
    first.close();
    // The command ended here, as with Ctrl+C.
    const next = openLedger(path);
    expect(next.spent).toBe(2.75);
    // The same run again: what the first may have cost stays counted.
    next.starts("b", 2.5)(0.5);
    next.close();
    const last = openLedger(path);
    expect(last.spent).toBe(3.25);
    last.close();
  });

  test("is of one command at a time, even one that has written no name yet", () => {
    const own = openLedger(path);
    expect(() => openLedger(path)).toThrow("has the ledger");
    writeFileSync(`${path}.lock`, "");
    expect(() => openLedger(path)).toThrow("delete");
    own.close();
    openLedger(path).close();
  });
});
