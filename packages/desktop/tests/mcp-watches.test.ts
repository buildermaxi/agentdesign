import { describe, expect, test } from "bun:test";
import {
  type AgentSetup,
  type AgentsActivity,
  readMcpReport,
  type ServerEntry,
} from "@opendesign/core";
import { createMcpWatches } from "../src/mcp-watches.ts";
import type { Place, PlaceState } from "../src/places.ts";

const FAR = "https://design.example.com";
const OTHER = "https://other.example.com";
const LOCAL_URL = "http://127.0.0.1:7431/mcp";

/** Settings, and a page of a design. */
type Page = { name: string };

function place(
  name: string | null,
  at: Place["at"],
  how: { state?: PlaceState; off?: string; notice?: string } = {},
) {
  const { state = { is: "there" }, off, notice = null } = how;
  const url = at === null ? LOCAL_URL : `${at.origin}/mcp`;
  const agents =
    off === undefined ? { on: true, url } : { on: false, reason: "failed", message: off };
  const calls = [
    {
      id: 1,
      tool: name ?? "local",
      agent: "a",
      time: "2026-12-30T10:00:00.000Z",
      duration: 1,
      failure: null,
    },
  ];
  const activity: AgentsActivity = { agents: [], calls };
  const own = { setup: null as AgentSetup | null };
  const setups = { report: () => own.setup, end: () => void (own.setup = null) };
  return Object.assign(own, {
    at,
    name,
    state,
    notice,
    link: { remote: at !== null, now: state.is === "there" ? { agents } : null },
    agents: { activity, setups },
  }) as unknown as Place & typeof own;
}

const entry = (origin: string, more: Partial<ServerEntry> = {}): ServerEntry => ({
  origin,
  label: null,
  pinned: false,
  projects: [],
  busy: false,
  state: { is: "in", name: "Ann", until: "2027-01-01T00:00:00.000Z" },
  link: { problem: null, paused: null, lastSeen: null, nextTry: null },
  ...more,
});

function window(all: Place[], here: Place, servers: ServerEntry[] = [entry(FAR), entry(OTHER)]) {
  const page: Page = { name: "window" };
  const at = { here };
  const mcp = createMcpWatches<Page>({
    places: { local: all[0]!, all: () => all, report: () => ({ servers }) },
    here: () => at.here,
    bridge: "/opt/agentdesign/mcp.mjs",
    client: () => "codex",
  });
  /** What the page is told once it watches `of`: always what the renderer accepts. */
  const told = (of: Parameters<typeof mcp.watch>[1]) => {
    mcp.watch(page, of);
    const report = mcp.report(page);
    if (report !== null) expect(readMcpReport(structuredClone(report))).toEqual(report);
    return report;
  };
  return { page, mcp, told, at };
}

const SETUP: AgentSetup = {
  client: "codex",
  project: "Shop",
  design: null,
  tells: true,
  read: null,
  candidates: [],
  missed: null,
};

describe("what a page is told of an MCP server", () => {
  const local = place(null, null);
  const shop = place("Shop", { origin: FAR, project: "shop" });
  const bank = place("Bank", { origin: FAR, project: "bank" });

  test("is nothing until it shows one, nor once it no longer does", () => {
    const { page, mcp, told } = window([local], local);
    expect(mcp.report(page)).toBeNull();
    expect(mcp.tellsOf(page, local)).toBe(false);
    expect(mcp.placeOf(page)).toBeNull();
    expect(told("here")).toMatchObject({ origin: null, client: "codex" });
    expect(told(null)).toBeNull();
    expect(mcp.isWatching(page)).toBe(false);
  });

  test("is of the server of what shows, or of the one picked, and never of another", () => {
    const { page, mcp, told } = window([local, shop, bank], bank);
    expect(told("here")).toMatchObject({
      origin: FAR,
      server: { state: "on", url: `${FAR}/mcp`, remote: true },
      // Each project of that server apart, the one in front first.
      logs: [
        { project: "Bank", calls: [{ tool: "Bank" }] },
        { project: "Shop", calls: [{ tool: "Shop" }] },
      ],
    });
    expect([local, shop, bank].map((each) => mcp.tellsOf(page, each))).toEqual([false, true, true]);
    expect(told({ origin: null })).toMatchObject({
      origin: null,
      server: { state: "on", url: LOCAL_URL, remote: false },
      logs: [{ project: null, calls: [{ tool: "local" }] }],
    });
    expect([local, shop, bank].map((each) => mcp.tellsOf(page, each))).toEqual([
      true,
      false,
      false,
    ]);
  });

  test("with nothing open there, is its address and no log", () => {
    const { page, mcp, told } = window([local, shop], local);
    expect(told({ origin: OTHER })).toMatchObject({
      origin: OTHER,
      server: { state: "on", url: `${OTHER}/mcp`, remote: true },
      logs: [],
      setup: null,
    });
    expect(mcp.placeOf(page)).toBeNull();
    expect(mcp.addressOf(OTHER)).toBe(`${OTHER}/mcp`);
    expect(mcp.addressOf(null)).toBe(LOCAL_URL);
  });

  test("has the agent being connected, whichever of its projects it is in", () => {
    const { page, mcp, told } = window([local, shop, bank], shop);
    bank.setup = SETUP;
    expect(told("here")?.setup).toEqual(SETUP);
    expect(mcp.placeOf(page)).toBe(bank);
    expect(told({ origin: null })?.setup).toBeNull();
    bank.setup = null;
    expect(told("here")?.setup).toBeNull();
    expect(mcp.placeOf(page)).toBe(shop);
  });
});

describe("a snippet copied", () => {
  test("is for the design in front, and ends what was connected to that server from another project", () => {
    const local = place(null, null);
    const shop = place("Shop", { origin: FAR, project: "shop" });
    const bank = place("Bank", { origin: FAR, project: "bank" });
    const { page, mcp, told, at } = window([local, shop, bank], shop);
    const read = { agent: "codex", tool: "get_tree", time: "2026-12-30T10:00:00.000Z", call: 1 };
    local.setup = SETUP;
    for (const before of [SETUP, { ...SETUP, read }]) {
      bank.setup = before;
      mcp.watch(page, "here");
      expect(mcp.startIn(page)).toBe(shop);
      expect(bank.setup).toBeNull();
    }
    // That of another server goes on.
    expect(local.setup).toEqual(SETUP);
    // With none of that server in front, the first open one.
    at.here = local;
    expect(told({ origin: FAR })?.setup).toBeNull();
    expect(mcp.startIn(page)).toBe(shop);
    mcp.watch(page, { origin: OTHER });
    expect(mcp.startIn(page)).toBeNull();
  });
});

test("a project that asks who one is tells nothing of its agents, and is connected to by none", () => {
  const asks: PlaceState = { is: "asks", message: null, busy: false };
  const shop = place("Shop", { origin: FAR, project: "shop" }, { state: asks });
  const bank = place("Bank", { origin: FAR, project: "bank" });
  shop.setup = SETUP;
  const { page, mcp, told } = window([place(null, null), shop, bank], shop);
  expect(told("here")).toMatchObject({ setup: null, logs: [{ project: "Bank" }] });
  expect(told("here")?.logs).toHaveLength(1);
  expect(mcp.placeOf(page)).toBe(bank);
  expect(mcp.startIn(page)).toBe(bank);
});

describe("how a server is", () => {
  const at = { origin: FAR, project: "shop" };
  test.each<[string, Parameters<typeof place>[2], object]>([
    ["starting", { state: { is: "connecting" } }, { state: "waiting" }],
    ["off", { off: "Port 7431 is taken." }, { state: "off", message: "Port 7431 is taken." }],
    [
      "never to be",
      { state: { is: "failed", message: "It crashed." } },
      { state: "off", message: "It crashed." },
    ],
  ])("this machine's: %s", (_, how, server) => {
    const local = place(null, null, how);
    const { told, mcp } = window([local], local);
    expect(told("here")?.server).toMatchObject(server);
    expect(mcp.addressOf(null)).toBeNull();
  });

  test.each<[string, PlaceState, string]>([
    ["away", { is: "away", step: "network", since: "", message: "No answer." }, "No answer."],
    ["paused", { is: "paused", since: "" }, "paused"],
    ["asking who one is", { is: "asks", message: null, busy: false }, "not signed in"],
  ])("one elsewhere, open: %s", (_, state, message) => {
    const shop = place("Shop", at, { state });
    const { told } = window([place(null, null), shop], shop);
    const { server } = told("here")!;
    expect(server.state).toBe("off");
    expect(server.state === "off" && server.message).toContain(message);
  });

  test("a project that answers has the last word on its server", () => {
    const away = place("Shop", at, {
      state: { is: "away", step: "network", since: "", message: "No answer." },
    });
    const bank = place("Bank", { origin: FAR, project: "bank" });
    const { told } = window([place(null, null), away, bank], away);
    expect(told("here")?.server.state).toBe("on");
  });

  const link = { problem: null, paused: null, lastSeen: null, nextTry: null };
  test.each<[string, Partial<ServerEntry>, object]>([
    ["signed out", { state: { is: "signed-out" } }, { state: "off" }],
    ["paused", { link: { ...link, paused: "2026-12-30T10:00:00.000Z" } }, { state: "off" }],
    [
      "away",
      { link: { ...link, problem: { step: "network", since: "", message: "No answer." } } },
      { state: "off", message: "No answer." },
    ],
    ["not asked yet", { state: { is: "unknown" } }, { state: "waiting" }],
  ])("one elsewhere, with nothing open: %s", (_, more, server) => {
    const local = place(null, null);
    const { told } = window([local], local, [entry(FAR, more)]);
    expect(told({ origin: FAR })?.server).toMatchObject(server);
  });
});
