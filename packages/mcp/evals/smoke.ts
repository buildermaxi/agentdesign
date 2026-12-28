// The checks of the evals, checked (`bun run smoke:serve`): with no model, on the real server and its
// Chromium. The good answer to each case passes; doing nothing, and answers that are nearly right, fail. Else a run would measure
// the evals and not the agent.

import { connectAgent } from "@opendesign/mcp/testing";
import { beforeAll, expect, test } from "bun:test";
import { buildServe } from "../../../scripts/build.ts";
import type { EvalCase } from "./case.ts";
import { CASES } from "./cases.ts";
import { NEAR_MISSES, OTHER_GOOD_ANSWERS, SOLUTIONS, solveWith } from "./solutions.ts";
import { runCase } from "./world.ts";

beforeAll(async () => {
  expect(await buildServe()).toBe(true);
});

const each = CASES.map((one): [string, EvalCase] => [one.id, one]);

test("each case has a solution, and an ID of its own", () => {
  expect(Object.keys(SOLUTIONS).toSorted()).toEqual(CASES.map(({ id }) => id).toSorted());
});

/** What is wrong with the work of `solve` on a case. */
async function problemsOf(
  id: string,
  solve: (typeof NEAR_MISSES)[number]["solve"],
): Promise<string[]> {
  const { problems } = await runCase(
    CASES.find((one) => one.id === id)!,
    async ({ url }) => {
      const agent = await connectAgent(url, "solver");
      try {
        return await solveWith(agent, solve);
      } finally {
        await agent.close();
      }
    },
  );
  return problems;
}

test.each(Object.entries(SOLUTIONS))("%s: the good answer passes", async (id, solve) => {
  expect(await problemsOf(id, solve)).toEqual([]);
});

test.each(OTHER_GOOD_ANSWERS)("$id: passes too: $what", async ({ id, solve }) => {
  expect(await problemsOf(id, solve)).toEqual([]);
});

test.each(NEAR_MISSES)("$id: fails: $what", async ({ id, solve }) => {
  expect(await problemsOf(id, solve)).not.toEqual([]);
});

test.each(each)("%s: an agent that only says it is done fails", async (_, one) => {
  const { problems } = await runCase(one, async () => ({ calls: [], answer: "Done!" }));
  expect(problems).not.toEqual([]);
});
