import { describe, expect, test } from "bun:test";
import {
  agentReadsAnswer,
  type DocumentReads,
  MAX_AGENT_NAME_LENGTH,
  MAX_DOCUMENT_READS,
  MAX_READ_DOCUMENTS,
  readAgentReads,
} from "../src/index.ts";

const READ = { call: 6, agent: "codex", tool: "get_tree", time: "2026-12-29T10:00:00.000Z" };
const READS: DocumentReads = { document: "d", generation: 0, reads: [READ] };

describe("readAgentReads", () => {
  test("accepts what a host tells, none included", () => {
    expect(readAgentReads([])).toEqual([]);
    expect(readAgentReads(structuredClone([READS]))).toEqual([READS]);
    expect(readAgentReads(structuredClone(agentReadsAnswer([READS])))).toEqual([READS]);
  });

  test("keeps the reads alone of a host of 0.3.0, which told the work by request too", () => {
    const request = { agent: "codex", board: null, changes: 1, undone: 0, saved: "saved" };
    const work = { ...READS, revision: 5, requests: [request], checks: [], failures: [] };
    expect(readAgentReads([work])).toEqual([READS]);
  });

  test.each<object>([
    { document: 1 },
    { generation: -1 },
    { reads: null },
    { reads: [{ ...READ, call: "6" }] },
    { reads: [{ ...READ, agent: "x".repeat(MAX_AGENT_NAME_LENGTH + 1) }] },
    { reads: [{ ...READ, time: "just now" }] },
    { reads: Array.from({ length: MAX_DOCUMENT_READS + 1 }, () => READ) },
  ])("refuses a document's reads with %j", (partial) => {
    expect(readAgentReads([{ ...READS, ...partial }])).toBeUndefined();
  });

  test("refuses what is no list, and too long a one", () => {
    expect(readAgentReads(READS)).toBeUndefined();
    expect(readAgentReads(null)).toBeUndefined();
    const many = Array.from({ length: MAX_READ_DOCUMENTS + 1 }, () => READS);
    expect(readAgentReads(many.slice(1))).toHaveLength(MAX_READ_DOCUMENTS);
    expect(readAgentReads(many)).toBeUndefined();
  });
});

test("what an app of 0.3.0 asks for is all there: it refuses a document with a key more or less", () => {
  const keys = ["document", "generation", "revision", "requests", "checks", "failures", "reads"];
  const [answer] = agentReadsAnswer([READS]);
  expect(Object.keys(answer!).toSorted()).toEqual(keys.toSorted());
});
