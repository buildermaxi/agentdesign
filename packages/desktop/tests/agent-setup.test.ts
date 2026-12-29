import { describe, expect, test } from "bun:test";
import {
  type AgentCall,
  type AgentRead,
  type AgentsActivity,
  type AgentWork,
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
  });
  const activity = (): AgentsActivity => ({
    agents: [...new Set(calls.map(({ agent }) => agent))].map((name) => {
      const { time } = calls.findLast((each) => each.agent === name)!;
      return { name, lastCall: time, document: null, working: [] };
    }),
    calls: calls.toReversed(),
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
  s.all.begin(client);
  s.tell();
  return s;
}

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
    s.all.begin("claude-code");
    late(s.activity(), s.work());
    s.tell();
    expect(s.all.report()).toMatchObject({ read: null, candidates: [], missed: null });
  });

  test("by one that called before under that name is for the person to say", () => {
    const s = setups();
    s.call("claude-code", { read: "d-card" });
    s.all.begin("claude-code");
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

  test("what the others at work do meanwhile is not told as the new one's", () => {
    const s = setups();
    s.call("codex-mcp-client");
    s.all.begin("claude-code");
    s.tell();
    s.call("codex-mcp-client", { failure: "No such node." });
    s.call("codex-mcp-client", { read: "d-home" });
    s.tell();
    expect(s.all.report()?.missed).toBeNull();
  });

  test("on a server elsewhere, a name is that of an access: the person says it", () => {
    const s = setups();
    s.at.place = { project: "Shop, on design.example.com", remote: true };
    s.all.begin("claude-code");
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
    s.all.begin("claude-code");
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

  test("a read made before the server first answered counts, on this machine and elsewhere", () => {
    const here = setups();
    here.call("codex-mcp-client", { read: "d-card" });
    here.all.begin("claude-code");
    here.call("claude-code", { read: "d-card" });
    here.tell();
    expect(here.all.report()).toMatchObject({ read: { agent: "claude-code" } });

    const away = setups();
    away.at.place = { project: "Shop, on design.example.com", remote: true };
    away.call("codex", { read: "d-card" });
    // The panel was open: what it had says what came before, whatever the clock of the server.
    away.tell();
    away.all.begin("claude-code");
    away.call("claude", { read: "d-card" });
    away.tell();
    expect(away.all.report()?.candidates.map(({ agent }) => agent)).toEqual(["claude"]);
  });

  test("a server that starts again counts its calls from 1, and names the design anew", () => {
    const s = setups();
    for (let i = 0; i < 9; i++) s.call("codex-mcp-client");
    s.all.begin("claude-code");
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
    s.all.begin("claude-code");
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
    s.all.begin("codex");
    s.tell();
    expect(s.all.report()).toMatchObject({ client: "codex", read: null, candidates: [] });
  });
});
