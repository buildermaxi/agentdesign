// The checks of the evals, checked (`bun run smoke:serve`): with no model, on the real server and its
// Chromium. The good answer to each case passes, and doing nothing fails each. Else a run would measure
// the evals and not the agent.

import { connectAgent } from "@opendesign/mcp/testing";
import { beforeAll, expect, test } from "bun:test";
import { buildServe } from "../../../scripts/build.ts";
import type { EvalCase } from "./case.ts";
import { CASES } from "./cases.ts";
import { SOLUTIONS, solveWith } from "./solutions.ts";
import { runCase } from "./world.ts";

beforeAll(async () => {
  expect(await buildServe()).toBe(true);
});

const each = CASES.map((one): [string, EvalCase] => [one.id, one]);

test("each case has a solution, and an ID of its own", () => {
  expect(Object.keys(SOLUTIONS).toSorted()).toEqual(CASES.map(({ id }) => id).toSorted());
});

test.each(each)("%s: the good answer passes", async (id, one) => {
  const { problems } = await runCase(one, async ({ url }) => {
    const agent = await connectAgent(url, "solver");
    try {
      return await solveWith(agent, SOLUTIONS[id] as (typeof SOLUTIONS)[string]);
    } finally {
      await agent.close();
    }
  });
  expect(problems).toEqual([]);
});

test.each(each)("%s: an agent that only says it is done fails", async (_, one) => {
  const { problems } = await runCase(one, async () => ({ calls: [], answer: "Done!" }));
  expect(problems).not.toEqual([]);
});
