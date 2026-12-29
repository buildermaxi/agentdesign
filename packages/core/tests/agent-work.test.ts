import { describe, expect, test } from "bun:test";
import {
  type AgentCheck,
  type AgentRequest,
  type AgentWork,
  type DocumentWork,
  MAX_AGENT_NAME_LENGTH,
  MAX_WORK_DOCUMENTS,
  MAX_WORK_NODES,
  readAgentWork,
} from "../src/index.ts";

const TIME = "2026-12-29T10:00:00.000Z";
const REQUEST: AgentRequest = {
  agent: "claude",
  board: "b",
  key: { kind: "comment", id: "c" },
  time: TIME,
  revision: 4,
  changes: 2,
  undone: 1,
  nodeIds: ["n"],
  saved: "pending",
  calls: [1, 2],
};
const CHECK: AgentCheck = {
  call: 3,
  agent: "claude",
  board: "b",
  tool: "lint",
  time: TIME,
  revision: 4,
  nodeIds: ["b"],
  modes: ["dark"],
  widths: [],
  result: {
    state: "done",
    findings: 0,
    filtered: 1,
    skipped: ["contrast"],
    notChecked: ["missing-font"],
    fontsLate: true,
  },
};
const WORK: DocumentWork = {
  document: "d",
  generation: 0,
  revision: 5,
  requests: [REQUEST],
  checks: [CHECK],
  failures: [{ call: 5, agent: "codex", board: null }],
  reads: [{ call: 6, agent: "codex", tool: "get_tree", time: TIME }],
};

describe("readAgentWork", () => {
  test.each<AgentWork>([
    [],
    [WORK],
    [
      {
        ...WORK,
        requests: [
          { ...REQUEST, board: null, key: { kind: "change", revision: 3 }, saved: "failed" },
          { ...REQUEST, key: { kind: "transaction", id: "t" }, nodeIds: [], calls: [] },
        ],
        checks: [
          { ...CHECK, tool: "screenshot", result: { ...CHECK.result, findings: null } as never },
          { ...CHECK, widths: [320, 768], result: { state: "unavailable", reason: "busy" } },
        ],
      },
    ],
  ])("accepts %j", (...work) => {
    expect(readAgentWork(structuredClone(work))).toEqual(work);
  });

  const request = (partial: object) => ({ requests: [{ ...REQUEST, ...partial }] });
  const check = (partial: object) => ({ checks: [{ ...CHECK, ...partial }] });
  const result = (partial: object) => check({ result: { ...CHECK.result, ...partial } });
  test.each<object>([
    { document: 1 },
    { generation: -1 },
    { revision: 1.5 },
    { text: "What the call was given." },
    request({ agent: "x".repeat(MAX_AGENT_NAME_LENGTH + 1) }),
    request({ board: 1 }),
    request({ key: { kind: "time", id: "c" } }),
    request({ key: { kind: "change", id: "c" } }),
    request({ key: { kind: "comment", revision: 1 } }),
    request({ time: "just now" }),
    request({ undone: 3 }),
    request({ saved: "maybe" }),
    request({ nodeIds: Array.from({ length: MAX_WORK_NODES + 1 }, () => "n") }),
    request({ calls: ["1"] }),
    request({ args: { text: "secret" } }),
    check({ tool: "get_tree" }),
    check({ widths: [-1] }),
    check({ modes: [1] }),
    check({ result: { state: "unavailable" } }),
    check({ result: { state: "unavailable", reason: null } }),
    result({ findings: -1 }),
    result({ fontsLate: "no" }),
    result({ skipped: undefined }),
    result({ image: "data:" }),
    { failures: [{ call: 5, agent: "codex" }] },
    { failures: [{ call: 5, agent: "codex", board: null, message: "It was refused." }] },
  ])("refuses a document's work with %j", (partial) => {
    expect(readAgentWork([{ ...WORK, ...partial }])).toBeUndefined();
  });

  test("refuses what is no list, and too long a one", () => {
    expect(readAgentWork(WORK)).toBeUndefined();
    expect(readAgentWork(null)).toBeUndefined();
    const many = Array.from({ length: MAX_WORK_DOCUMENTS + 1 }, () => WORK);
    expect(readAgentWork(many.slice(1))).toHaveLength(MAX_WORK_DOCUMENTS);
    expect(readAgentWork(many)).toBeUndefined();
  });
});
