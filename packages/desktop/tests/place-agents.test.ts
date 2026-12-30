import { expect, test } from "bun:test";
import type { AgentsActivity } from "@opendesign/core";
import { createPlaceAgents } from "../src/place-agents.ts";

const TIME = "2026-12-30T10:00:00.000Z";
const ACTIVITY: AgentsActivity = {
  agents: [{ name: "claude", lastCall: TIME, document: null, working: [] }],
  calls: [{ id: 1, tool: "get_tree", agent: "claude", time: TIME, duration: 1, failure: null }],
};
const NOTHING: AgentsActivity = { agents: [], calls: [] };

test("what is forgotten does not come back with an answer that was on its way", async () => {
  const answers: ((activity: AgentsActivity | null) => void)[] = [];
  const reported: AgentsActivity[] = [];
  const agents = createPlaceAgents({
    requests: {
      agents: () => new Promise((resolve) => answers.push(resolve)),
      reads: () => Promise.resolve([]),
    },
    setup: {
      tabs: () => [],
      front: () => null,
      environment: () => "one",
      place: () => ({ project: "Shop", remote: false }),
      now: () => 0,
    },
    isShown: () => true,
    onReport: () => reported.push(agents.activity),
  });
  const asked = async (count: number) => {
    agents.askSoon();
    while (answers.length < count) await Bun.sleep(5); // oxlint-disable-line no-await-in-loop -- until it asks
  };
  await asked(1);
  answers[0]!(ACTIVITY);
  await Bun.sleep(5);
  expect(agents.activity).toEqual(ACTIVITY);
  await agents.setups.begin("codex");
  await asked(2);
  agents.forget();
  expect(agents.activity).toEqual(NOTHING);
  expect(agents.setups.report()).toBeNull();
  answers[1]!(ACTIVITY);
  await Bun.sleep(5);
  expect(agents.activity).toEqual(NOTHING);
  expect(reported).toEqual([ACTIVITY]);
  // Asked since, it is of who looks now.
  await asked(3);
  answers[2]!(ACTIVITY);
  await Bun.sleep(5);
  expect(agents.activity).toEqual(ACTIVITY);
  agents.close();
});
