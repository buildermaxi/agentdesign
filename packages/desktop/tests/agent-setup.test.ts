import { describe, expect, test } from "bun:test";
import {
  type AgentCall,
  type AgentRead,
  type AgentsActivity,
  type AgentWork,
  MAX_AGENT_CALLS,
  MAX_SETUP_CANDIDATES,
} from "@opendesign/core";
import { createAgentSetups } from "../src/agent-setup.ts";

const START = Date.parse("2026-12-29T10:00:00.000Z");

/** A window with tabs "card" (document `d-card`) and "home", the first in front, on a server. */
function setups() {
  const at = {
    tabs: [
      { id: 1, document: "d-card", path: "/d/Card.opendesign" },
      { id: 2, document: "d-home", path: "/d/Home.opendesign" },
    ],
    front: 1 as number | null,
    environment: "one" as string | null,
    place: { project: "This computer", remote: false },
    /** How the server says what it was called for, asked at a copy. */
    answer: async (): Promise<AgentsActivity | null> => activity(),
  };
  const calls: AgentCall[] = [];
  const reads = new Map<string, AgentRead[]>();
  let id = 0;
  /** One clock for the app and its server: each thing that is done takes a moment. */
  let clock = START;
  const tick = () => new Date(++clock).toISOString();
  const all = createAgentSetups({
    tabs: () => at.tabs,
    front: () => at.front,
    environment: () => at.environment,
    place: () => at.place,
    now: () => ++clock,
    activity: () => at.answer(),
    answerMs: 20,
  });
  const activity = (): AgentsActivity => ({
    agents: [...new Set(calls.map(({ agent }) => agent))].map((name) => {
      const { time } = calls.findLast((each) => each.agent === name)!;
      return { name, lastCall: time, document: null, working: [] };
    }),
    calls: calls.slice(-MAX_AGENT_CALLS).toReversed(),
  });
  const work = (): AgentWork =>
    [...reads].map(([document, own]) => ({
      document,
      generation: 1,
      revision: 0,
      requests: [],
      checks: [],
      failures: [],
      reads: own,
    }));
  return {
    at,
    all,
    activity,
    work,
    /** A call of `agent`: a read of `document`, a failure, or neither. */
    call(agent: string, how: { read?: string; failure?: string } = {}) {
      const { read, failure } = how;
      const failed = failure === undefined ? null : { reason: "x", message: failure };
      const tool = read === undefined ? "list_files" : "get_tree";
      const time = tick();
      calls.push({ id: ++id, tool, agent, time, duration: 1, failure: failed });
      if (read === undefined) return id;
      const others = (reads.get(read) ?? []).filter((each) => each.agent !== agent);
      reads.set(read, [{ call: id, agent, tool, time: tick() }, ...others]);
      return id;
    },
    /** The server starts again: it knows nothing, and counts from 1. */
    restart(environment: string) {
      at.environment = environment;
      calls.length = 0;
      reads.clear();
      id = 0;
    },
    tell: () => all.ask()(activity(), work()),
  };
}

/** The snippet of `client` was copied, and what the server had then is known. */
function begun(client: Parameters<ReturnType<typeof setups>["all"]["begin"]>[0] = "claude-code") {
  const s = setups();
  void s.all.begin(client);
  s.tell();
  return s;
}

const SHOP = { project: "Shop, on design.example.com", remote: true };

describe("the first read of a client being connected", () => {
  test("of the design in front at the copy ends it: who, where, which and when", () => {
    const s = begun();
    expect(s.all.active).toBe(true);
    expect(s.all.report()).toMatchObject({ read: null, candidates: [], missed: null });
    const call = s.call("claude-code", { read: "d-card" });
    s.tell();
    expect(s.all.active).toBe(false);
    expect(s.all.report()).toEqual({
      client: "claude-code",
      project: "This computer",
      design: { name: "Card", path: "/d/Card.opendesign" },
      tells: true,
      read: { call, agent: "claude-code", tool: "get_tree", time: expect.any(String) },
      candidates: [],
      missed: null,
    });
    // What comes next changes nothing of it.
    s.call("claude-code", { read: "d-home" });
    s.tell();
    expect(s.all.report()?.read?.call).toBe(call);
  });

  test("is no discovery, no failed call and no read of another design", () => {
    const s = begun();
    s.call("claude-code");
    s.tell();
    expect(s.all.report()).toMatchObject({ read: null, missed: { kind: "called" } });
    s.call("claude-code", { read: "d-home" });
    s.tell();
    expect(s.all.report()).toMatchObject({
      read: null,
      missed: { kind: "elsewhere", name: "Home" },
    });
    s.call("claude-code", { failure: "Which file?" });
    s.tell();
    expect(s.all.report()).toMatchObject({
      read: null,
      missed: { kind: "failed", message: "Which file?" },
    });
    s.call("claude-code", { read: "d-nowhere" });
    s.tell();
    expect(s.all.report()).toMatchObject({ read: null, missed: { kind: "elsewhere", name: null } });
  });

  test("is none that was made before the copy", () => {
    const s = setups();
    s.call("claude-code", { read: "d-card" });
    // Asked before the copy, answered after it.
    const late = s.all.ask();
    void s.all.begin("claude-code");
    late(s.activity(), s.work());
    s.tell();
    expect(s.all.report()).toMatchObject({ read: null, candidates: [], missed: null });
  });

  test("by one that called before under that name is for the person to say", () => {
    const s = setups();
    s.call("claude-code", { read: "d-card" });
    void s.all.begin("claude-code");
    s.tell();
    const call = s.call("claude-code", { read: "d-card" });
    s.tell();
    expect(s.all.report()).toMatchObject({ read: null, candidates: [{ call }] });
    // One that read nothing of it ends nothing.
    s.all.end("codex");
    expect(s.all.active).toBe(true);
    s.all.end("claude-code");
    expect(s.all.report()).toMatchObject({ read: { call }, candidates: [] });
  });

  test("by another client, or of a client with no name of its own, is for the person to say", () => {
    for (const [client, agent] of [
      ["claude-code", "codex-mcp-client"],
      ["other", "claude-code"],
    ] as const) {
      const s = begun(client);
      s.call(agent, { read: "d-card" });
      s.tell();
      expect(s.all.report()).toMatchObject({ read: null, candidates: [{ agent }] });
    }
  });

  test("whoever reads again keeps its place, and is still the one that is said", () => {
    const s = begun("other");
    s.call("one", { read: "d-card" });
    s.tell();
    s.call("two", { read: "d-card" });
    s.tell();
    const call = s.call("one", { read: "d-card" });
    s.tell();
    expect(s.all.report()?.candidates.map(({ agent }) => agent)).toEqual(["one", "two"]);
    s.all.end("one");
    expect(s.all.report()).toMatchObject({ read: { call, agent: "one" } });
  });

  test("past the most that show, the last to come are offered", () => {
    const s = begun("other");
    const names = Array.from({ length: MAX_SETUP_CANDIDATES + 1 }, (_, at) => `agent ${at}`);
    for (const name of names) {
      s.call(name, { read: "d-card" });
      s.tell();
    }
    expect(s.all.report()?.candidates.map(({ agent }) => agent)).toEqual(names.slice(1));
  });

  test("one that no longer shows comes back as it reads again, and the others keep their order", () => {
    const s = begun("other");
    const names = Array.from({ length: MAX_SETUP_CANDIDATES + 1 }, (_, at) => `agent ${at}`);
    for (const name of [...names, "agent 3", "agent 0"]) {
      s.call(name, { read: "d-card" });
      s.tell();
    }
    const offered = s.all.report()?.candidates.map(({ agent }) => agent);
    expect(offered).toEqual([...names.slice(2), "agent 0"]);
  });

  test("what the others at work do meanwhile is not told as the new one's", () => {
    const s = setups();
    s.call("codex-mcp-client");
    void s.all.begin("claude-code");
    s.tell();
    s.call("codex-mcp-client", { failure: "No such node." });
    s.call("codex-mcp-client", { read: "d-home" });
    s.tell();
    expect(s.all.report()?.missed).toBeNull();
  });

  test("on a server elsewhere, a name is that of an access: the person says it", async () => {
    const s = setups();
    s.at.place = SHOP;
    await s.all.begin("claude-code");
    s.tell();
    // Whatever it is: an access may be called as a client is.
    const call = s.call("claude-code", { read: "d-card" });
    s.tell();
    expect(s.all.report()).toMatchObject({ read: null, candidates: [{ call }] });
    s.all.end("claude-code");
    expect(s.all.report()).toMatchObject({
      project: "Shop, on design.example.com",
      read: { call },
    });
  });
});

describe("while it waits", () => {
  test("over Home, the design is the first one shown after, and stays that one", () => {
    const s = setups();
    s.at.front = null;
    void s.all.begin("claude-code");
    s.tell();
    s.call("claude-code", { read: "d-home" });
    s.tell();
    expect(s.all.report()).toMatchObject({ design: null, read: null });
    s.at.front = 2;
    expect(s.all.report()?.design?.name).toBe("Home");
    s.at.front = 1;
    s.tell();
    expect(s.all.report()).toMatchObject({
      design: { name: "Home" },
      read: { agent: "claude-code" },
    });
  });

  test("a design renamed is followed, and one closed leaves its place to the one in front", () => {
    const s = begun();
    s.at.tabs[0]!.path = "/d/Cart.opendesign";
    expect(s.all.report()?.design).toEqual({ name: "Cart", path: "/d/Cart.opendesign" });
    s.at.tabs.shift();
    s.at.front = 2;
    expect(s.all.report()?.design?.name).toBe("Home");
  });

  test("what was read of another design before the first was closed is not its first read", () => {
    const s = begun();
    s.call("claude-code", { read: "d-home" });
    s.tell();
    // Told only after: it was made while the other was asked for.
    s.call("claude-code", { read: "d-home" });
    s.at.tabs.shift();
    s.at.front = 2;
    s.all.follow();
    s.tell();
    expect(s.all.report()).toMatchObject({ design: { name: "Home" }, read: null, candidates: [] });
    s.call("claude-code", { read: "d-home" });
    s.tell();
    expect(s.all.report()).toMatchObject({ design: { name: "Home" }, read: { call: 3 } });
  });

  test("who read the design closed is not said of the one that takes its place", () => {
    const s = begun("other");
    s.call("one", { read: "d-card" });
    s.tell();
    s.at.tabs.shift();
    s.at.front = 2;
    s.all.end("one");
    expect(s.all.report()).toMatchObject({ design: { name: "Home" }, read: null, candidates: [] });
  });

  test("a read made before the server first answered counts", () => {
    const here = setups();
    here.call("codex-mcp-client", { read: "d-card" });
    void here.all.begin("claude-code");
    here.call("claude-code", { read: "d-card" });
    here.tell();
    expect(here.all.report()).toMatchObject({ read: { agent: "claude-code" } });
  });

  test("a client heard of before the copy is asked about, its calls past the list's end or not", () => {
    const s = setups();
    s.call("claude-code");
    s.tell();
    for (let i = 0; i < MAX_AGENT_CALLS; i++) s.call("codex-mcp-client");
    s.tell();
    void s.all.begin("claude-code");
    s.call("claude-code", { read: "d-card" });
    s.tell();
    expect(s.all.report()).toMatchObject({ read: null, candidates: [{ agent: "claude-code" }] });
    // The same when the panel heard of nothing before: the list begins too late to say it is new.
    const late = setups();
    late.call("claude-code");
    for (let i = 0; i < MAX_AGENT_CALLS; i++) late.call("codex-mcp-client");
    void late.all.begin("claude-code");
    late.call("claude-code", { read: "d-card" });
    late.tell();
    expect(late.all.report()).toMatchObject({ read: null, candidates: [{}] });
    // One that is new is still known as such after as many calls.
    const s2 = setups();
    for (let i = 0; i < 2 * MAX_AGENT_CALLS; i++) s2.call("codex-mcp-client");
    s2.tell();
    void s2.all.begin("claude-code");
    s2.call("claude-code", { read: "d-card" });
    s2.tell();
    expect(s2.all.report()).toMatchObject({ read: { agent: "claude-code" } });
  });

  test("a client heard of before its server started again is asked about", () => {
    const s = setups();
    s.call("claude-code");
    s.tell();
    s.restart("two");
    void s.all.begin("claude-code");
    s.call("claude-code", { read: "d-card" });
    s.tell();
    expect(s.all.report()).toMatchObject({ read: null, candidates: [{ agent: "claude-code" }] });
  });

  test("a server that starts again counts its calls from 1, and names the design anew", () => {
    const s = setups();
    for (let i = 0; i < 9; i++) s.call("codex-mcp-client");
    void s.all.begin("claude-code");
    s.tell();
    const late = s.all.ask();
    const [activity, work] = [s.activity(), s.work()];
    s.restart("two");
    s.at.tabs[0]!.document = "d-card-2";
    // The former one's answer is of the past.
    late(activity, work);
    s.call("claude-code", { read: "d-card-2" });
    s.tell();
    expect(s.all.report()?.read).toMatchObject({ call: 1, agent: "claude-code" });
  });

  test("a server that did not answer leaves it as it is; one that tells no read says so", () => {
    const s = setups();
    void s.all.begin("claude-code");
    s.all.ask()(null, null);
    expect(s.all.report()).toMatchObject({ tells: true });
    s.all.ask()(s.activity(), null);
    expect(s.all.report()).toMatchObject({ tells: false, read: null });
  });

  test("skipped, or done and dismissed, nothing of it is left; copied again, it starts again", () => {
    const s = begun();
    const late = s.all.ask();
    s.all.end(null);
    expect([s.all.active, s.all.report()]).toEqual([false, null]);
    s.call("claude-code", { read: "d-card" });
    late(s.activity(), s.work());
    expect(s.all.report()).toBeNull();
    void s.all.begin("codex");
    s.tell();
    expect(s.all.report()).toMatchObject({ client: "codex", read: null, candidates: [] });
  });
});

function away() {
  const s = setups();
  s.at.place = SHOP;
  const offered = () => s.all.report()?.candidates.map(({ agent }) => agent);
  return { ...s, offered };
}

describe("on a server elsewhere, whose clock is its own", () => {
  test("a read made before the copy, not told yet, is not offered; the next one is", async () => {
    const s = away();
    s.tell();
    // The panel has not heard of it as the snippet is copied.
    s.call("claude", { read: "d-card" });
    await s.all.begin("claude-code");
    s.tell();
    expect(s.offered()).toEqual([]);
    s.all.end("claude");
    expect(s.all.active).toBe(true);
    s.call("claude", { read: "d-card" });
    s.tell();
    expect(s.offered()).toEqual(["claude"]);
  });

  test("the first read made once it is copied counts, before any other answer", async () => {
    const s = away();
    await s.all.begin("claude-code");
    s.call("claude", { read: "d-card" });
    s.tell();
    expect(s.offered()).toEqual(["claude"]);
  });

  test("with no answer at the copy, what the first one after has is not offered", async () => {
    for (const answer of [async () => null, () => new Promise<null>(() => undefined)]) {
      const s = away();
      s.at.answer = answer;
      s.call("claude", { read: "d-card" });
      // oxlint-disable-next-line no-await-in-loop -- one case after the other
      await s.all.begin("claude-code");
      expect(s.all.active).toBe(true);
      s.tell();
      expect(s.offered()).toEqual([]);
      s.call("claude", { read: "d-card" });
      s.tell();
      expect(s.offered()).toEqual(["claude"]);
    }
  });

  test("once the design closed, a read of the next one from before is not offered", async () => {
    const s = away();
    await s.all.begin("claude-code");
    // The list of calls was asked before the read, that of the work after it.
    const [tell, before] = [s.all.ask(), s.activity()];
    s.call("claude", { read: "d-home" });
    tell(before, s.work());
    expect(s.all.report()?.missed).toMatchObject({ kind: "elsewhere", agent: "claude" });
    const asked = s.all.ask();
    s.at.tabs.shift();
    s.at.front = 2;
    s.all.follow();
    // Asked before it closed, it may lack what was read then: it says nothing of where to start.
    asked(before, s.work());
    expect(s.offered()).toEqual([]);
    s.tell();
    expect(s.offered()).toEqual([]);
    s.call("claude", { read: "d-home" });
    s.tell();
    expect(s.offered()).toEqual(["claude"]);
  });

  test("a server that starts again as it is asked counts from 1", async () => {
    const s = away();
    for (let i = 0; i < 9; i++) s.call("codex", { read: "d-card" });
    s.at.answer = async () => {
      const told = s.activity();
      s.restart("two");
      return told;
    };
    await s.all.begin("claude-code");
    s.tell();
    s.call("claude", { read: "d-card" });
    s.tell();
    expect(s.offered()).toEqual(["claude"]);
  });

  test("the last copied is the one followed, and none once the window left", async () => {
    const s = away();
    let answer: (() => void) | undefined;
    s.at.answer = () => new Promise((resolve) => (answer = () => resolve(s.activity())));
    const first = s.all.begin("claude-code");
    const late = answer;
    s.at.answer = async () => s.activity();
    await s.all.begin("codex");
    late?.();
    await first;
    expect(s.all.report()?.client).toBe("codex");
    s.at.answer = () => new Promise((resolve) => (answer = () => resolve(s.activity())));
    const third = s.all.begin("cursor");
    s.all.end(null);
    answer?.();
    await third;
    expect(s.all.report()).toBeNull();
  });
});
