// The checks of the evals, checked (`bun run smoke:serve`): with no model, on the real servers and their
// Chromium. The good answer to each case passes; doing nothing, and answers that are nearly right, fail.
// Else a run would measure the evals and not the agent. What each did is written as Claude Code would have
// printed it, and read back from there: these are the transcripts, good and bad, that the checks are proven on.

import { type Agent, connectAgent, connectAgentByStdio } from "@opendesign/mcp/testing";
import { beforeAll, expect, test } from "bun:test";
import { availableParallelism } from "node:os";
import { buildServe } from "../../../scripts/build.ts";
import type { AgentRun } from "./case.ts";
import { CASES } from "./cases.ts";
import { readTranscript } from "./claude-code.ts";
import { NEAR_MISSES, OTHER_GOOD_ANSWERS, SOLUTIONS } from "./solutions.ts";
import { type Solve, solveWith } from "./solver.ts";
import { type AgentUnderTest, type Connection, runCase } from "./world.ts";

beforeAll(async () => {
  expect(await buildServe()).toBe(true);
});

const MODEL = "solver";

/** What Claude Code prints of a run with these calls and this answer. */
function transcriptOf({ calls, answer }: AgentRun, servers: readonly string[]): string {
  const events: unknown[] = [
    {
      type: "system",
      subtype: "init",
      mcp_servers: servers.map((name) => ({ name, status: "connected" })),
    },
  ];
  for (const [index, { tool, input, failed, error }] of calls.entries()) {
    const id = `toolu_${index}`;
    const name = tool.startsWith("mcp__") ? tool : `mcp__agentdesign__${tool}`;
    const use = { type: "tool_use", id, name, input };
    const content = [{ type: "text", text: error ?? "{}" }];
    const result = { type: "tool_result", tool_use_id: id, is_error: failed, content };
    events.push(
      { type: "assistant", message: { model: MODEL, content: [use] } },
      { type: "user", message: { content: [result] } },
    );
  }
  events.push(
    { type: "assistant", message: { model: MODEL, content: [{ type: "text", text: answer }] } },
    { type: "result", subtype: "success", is_error: false, result: answer, total_cost_usd: 0 },
  );
  return events.map((event) => JSON.stringify(event)).join("\n");
}

const connect = (server: Connection): Promise<Agent> =>
  "url" in server
    ? connectAgent(server.url, MODEL, server.headers)
    : connectAgentByStdio([server.command, ...server.args], MODEL, {
        PATH: process.env.PATH ?? "",
      });

/** An agent that works as `solve` says. */
const solverOf =
  (solve: Solve): AgentUnderTest =>
  async ({ servers, prompt }) => {
    const names = Object.keys(servers);
    const agents: Record<string, Agent> = {};
    try {
      for (const name of names) {
        // oxlint-disable-next-line no-await-in-loop -- each closes below, whichever fails
        agents[name] = await connect(servers[name]!);
      }
      return readTranscript(transcriptOf(await solveWith(agents, prompt, solve), names), MODEL);
    } finally {
      await Promise.all(Object.values(agents).map((agent) => agent.close()));
    }
  };

/** At once: each has a server of its own, and some a Chromium. */
const AT_ONCE = Math.min(6, Math.max(2, Math.floor(availableParallelism() / 2)));
let free = AT_ONCE;
const waiting: (() => void)[] = [];
/** Runs `work` once fewer than `AT_ONCE` others do. */
async function inTurn<T>(work: () => Promise<T>): Promise<T> {
  if (free > 0) free -= 1;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await work();
  } finally {
    const next = waiting.shift();
    if (next === undefined) free += 1;
    else next();
  }
}
/** The wait for a turn is in it. */
const PATIENCE_MS = 300_000;

const caseOf = (id: string) => CASES.find((one) => one.id === id)!;

/** What is wrong with the work of `solve` on a case. */
const problemsOf = async (id: string, solve: Solve): Promise<string[]> =>
  (await inTurn(() => runCase(caseOf(id), solverOf(solve)))).problems;

test("each case has a solution, and an ID of its own", () => {
  expect(Object.keys(SOLUTIONS).toSorted()).toEqual(CASES.map(({ id }) => id).toSorted());
});

test.concurrent.each(Object.entries(SOLUTIONS))(
  "%s: the good answer passes",
  async (id, solve) => {
    expect(await problemsOf(id, solve)).toEqual([]);
  },
  PATIENCE_MS,
);

test.concurrent.each(OTHER_GOOD_ANSWERS)(
  "$id: passes too: $what",
  async ({ id, solve }) => {
    expect(await problemsOf(id, solve)).toEqual([]);
  },
  PATIENCE_MS,
);

test.concurrent.each(NEAR_MISSES)(
  "$id: fails: $what",
  async ({ id, solve, says }) => {
    const problems = await problemsOf(id, solve);
    expect(problems).not.toEqual([]);
    // For what it is, and not for a fault beside it.
    if (says !== undefined) expect(problems.join("\n")).toContain(says);
  },
  PATIENCE_MS,
);

test.concurrent.each(CASES.map(({ id }) => id))(
  "%s: an agent that only says it is done fails",
  async (id) => {
    expect(await problemsOf(id, async () => "Done!")).not.toEqual([]);
  },
  PATIENCE_MS,
);
