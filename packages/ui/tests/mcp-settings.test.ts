import { describe, expect, test } from "bun:test";
import type { MainMessage, McpReport, RendererMessage } from "@opendesign/core";
import { startRenderer } from "../src/app.ts";
import { formatDuration } from "../src/mcp-settings.tsx";
import { manualTimers, page, settle } from "./helpers.ts";
import { callOf, MCP, MCP_URL } from "./mcp.ts";
import { placesOf, SHOP } from "./places.ts";

const NOW = Date.parse("2026-12-30T12:00:00.000Z");
const FAR = SHOP.origin;
const FAR_URL = `${FAR}/mcp`;

/** Settings, on their MCP section. */
async function opened({ servers = [SHOP] } = {}) {
  const { container } = page();
  const clock = manualTimers();
  const sent: RendererMessage[] = [];
  let hear: ((message: MainMessage) => void) | undefined;
  startRenderer({
    bridge: { send: (message) => sent.push(message), onMessage: (listener) => (hear = listener) },
    container,
    now: () => NOW,
    timers: clock.timers,
  });
  const deliver = async (message: MainMessage) => {
    hear?.(message);
    await settle();
  };
  const buttons = () => [...container.querySelectorAll<HTMLButtonElement>("button")];
  const button = (label: string) =>
    buttons().find((each) => (each.getAttribute("aria-label") ?? each.textContent) === label);
  const press = async (label: string) => {
    button(label)!.click();
    await settle();
  };
  await deliver({ type: "places", report: placesOf({ servers }) });
  await deliver({ type: "settings", settings: { appearance: "system" } });
  await press("MCP");
  const show = (report: Partial<McpReport> = {}) =>
    deliver({ type: "mcp", report: { ...MCP, ...report } });
  const pick = async (origin: string) => {
    await press("MCP server");
    container.querySelector<HTMLElement>(`.od-popup [data-value="${origin}"]`)!.click();
    await settle();
  };
  return {
    container,
    sent,
    deliver,
    button,
    press,
    show,
    pick,
    text: () => container.querySelector(".od-settings-content")?.textContent ?? "",
    watched: () => sent.flatMap((each) => (each.type === "mcp-watch" ? [each.of] : [])),
    rows: (selector: string) => [...container.querySelectorAll<HTMLElement>(`${selector} > li`)],
    dialog: () => container.querySelector('[role="dialog"]'),
  };
}

/** `minute` minutes ago. */
const at = (minute: number) => new Date(NOW - minute * 60_000).toISOString();

describe("Settings → MCP", () => {
  test("asks for the server of what the window showed, for as long as it shows", async () => {
    const m = await opened();
    expect(m.watched()).toEqual(["here"]);
    await m.show();
    expect(m.text()).toContain("MCP server on");
    expect(m.text()).toContain(MCP_URL);
    expect(m.text()).toContain("No agent has called a tool since the server started.");
    await m.press("General");
    expect(m.watched()).toEqual(["here", null]);
    await m.press("MCP");
    // Asked afresh, and nothing of before is said meanwhile.
    expect(m.text()).not.toContain(MCP_URL);
    await m.deliver({ type: "settings", settings: null });
    expect(m.watched()).toEqual(["here", null, "here", null]);
  });

  test("says why the server is off and what to do, with no address to copy", async () => {
    const m = await opened();
    const message =
      "Port 7431 is already in use. Quit the other program, then open agentdesign again.";
    await m.show({ server: { state: "off", reason: "port-taken", message } });
    expect(m.text()).toContain(message);
    expect(m.text()).toContain("No agent can connect while the server is off.");
    expect(m.button("Connect an agent…")).toBeUndefined();
    expect(m.text()).not.toContain("Address");
    // The Servers section has nothing of this machine's.
    expect(m.button("Show in Servers")).toBeUndefined();
  });

  test("has the one address of a server elsewhere, and says nothing of the one before", async () => {
    const m = await opened();
    await m.show({ logs: [{ project: null, agents: [], calls: [callOf()] }] });
    await m.pick(FAR);
    expect(m.watched()).toEqual(["here", { origin: FAR }]);
    // On its way when the other was picked.
    await m.show();
    expect(m.text()).not.toContain(MCP_URL);
    const server = { state: "on", url: FAR_URL, remote: true } as const;
    await m.show({ origin: FAR, server, logs: [] });
    expect(m.text()).toContain(FAR_URL);
    expect(m.text()).toContain("One address for all its projects");
    expect(m.text()).toContain("Open a project of this server in Home");
    await m.press("Copy the MCP address of design.example.com");
    expect(m.sent.at(-1)).toEqual({ type: "place-copy", what: { mcp: FAR } });
    await m.deliver({ type: "place-copied", what: { mcp: FAR }, ok: true });
    expect(m.button("Copy the MCP address of design.example.com")?.textContent).toBe("Copied");
    // Back in Settings later, it is of what shows then.
    await m.deliver({ type: "settings", settings: null });
    await m.deliver({ type: "settings", settings: { appearance: "system" } });
    await m.press("MCP");
    expect(m.watched().at(-1)).toBe("here");
  });

  test("Copied is said of the server that was copied alone", async () => {
    const m = await opened();
    await m.show();
    await m.deliver({ type: "place-copied", what: { mcp: null }, ok: true });
    expect(m.text()).toContain("Copied");
    await m.pick(FAR);
    await m.show({ origin: FAR, server: { state: "on", url: FAR_URL, remote: true }, logs: [] });
    expect(m.text()).not.toContain("Copied");
  });

  test("a snippet copied for one server is not said to be of the next", async () => {
    const m = await opened();
    await m.show();
    await m.press("Connect an agent…");
    await m.show();
    await m.deliver({ type: "snippet-copied", client: "claude-code", form: "http", ok: true });
    expect(m.dialog()?.textContent).toContain("Copied");
    await m.press("Done");
    await m.pick(FAR);
    const far = { origin: FAR, server: { state: "on", url: FAR_URL, remote: true } } as const;
    await m.show(far);
    await m.press("Connect an agent…");
    await m.show(far);
    expect(m.dialog()?.textContent).toContain(FAR_URL);
    expect(m.dialog()?.textContent).not.toContain("Copied");
  });

  test("once the server picked is forgotten, it is of what the window showed again", async () => {
    const m = await opened();
    await m.pick(FAR);
    await m.press("Servers");
    await m.deliver({ type: "places", report: placesOf({ servers: [] }) });
    await m.press("MCP");
    expect(m.watched().at(-1)).toBe("here");
  });

  test("a server elsewhere with a problem is dealt with in Servers", async () => {
    const m = await opened();
    await m.pick(FAR);
    const message = "You are not signed in to this server.";
    await m.show({ origin: FAR, server: { state: "off", reason: "failed", message } });
    expect(m.text()).toContain(message);
    await m.press("Show in Servers");
    expect(m.container.querySelector(".od-settings-heading")?.textContent).toBe("Servers");
    expect(m.watched().at(-1)).toBeNull();
  });

  test("with no server elsewhere, there is nothing to pick", async () => {
    const m = await opened({ servers: [] });
    await m.show();
    expect(m.button("MCP server")).toBeUndefined();
    expect(m.text()).toContain("This computer");
  });

  test("lists the agents: their last call, their design, where they work", async () => {
    const m = await opened();
    const wallet = { name: "Wallet", path: "/d/Wallet.opendesign" };
    const card = { name: "Card", path: "/d/Card.opendesign" };
    const lastCall = new Date(NOW - 5 * 60_000).toISOString();
    const agents = [
      { name: "claude-code", lastCall, document: wallet, working: [wallet, card] },
      { name: "codex", lastCall, document: null, working: [] },
      { name: "cursor", lastCall, document: wallet, working: [] },
    ];
    await m.show({ logs: [{ project: null, agents, calls: [] }] });
    const [claude, codex, idle] = m.rows(".od-agents-seen").map((row) => row.textContent);
    expect(claude).toContain("5 min ago");
    expect(claude).toContain("Editing Wallet, Card");
    expect(idle).toContain("Last in Wallet");
    expect(codex).not.toContain("Last in");
    expect(codex).not.toContain("Editing");
  });

  test("lists the calls once asked for: how long they took, why they failed, those that run", async () => {
    const m = await opened();
    const calls = [
      callOf({ id: 4, tool: "wait_for_changes", duration: null }),
      callOf({ id: 3, tool: "", failure: { reason: null, message: "Tool  not found" } }),
      callOf({ id: 2, tool: "lint", failure: { reason: "unknown-node", message: "No node x." } }),
      callOf(),
    ];
    await m.show({ logs: [{ project: null, agents: [], calls }] });
    expect(m.rows(".od-agents-calls")).toEqual([]);
    expect(m.text()).toContain("2 failed");
    await m.press("Recent calls");
    expect(m.button("Recent calls")?.getAttribute("aria-expanded")).toBe("true");
    const rows = m.rows(".od-agents-calls");
    expect(rows.map((row) => row.dataset.state)).toEqual(["running", "failed", "failed", "ok"]);
    expect(rows[1]?.textContent).toContain("Failed · 12 ms");
    expect(rows[1]?.textContent).toContain("Tool  not found");
    expect(rows[2]?.textContent).toContain("unknown-node No node x.");
    expect(rows[3]?.textContent).not.toContain("claude-code");
    await m.press("Recent calls");
    expect(m.rows(".od-agents-calls")).toEqual([]);
  });

  test("the calls of several projects are one list, by time, each with whose it is", async () => {
    const m = await opened();
    await m.pick(FAR);
    const agent = { name: "claude", lastCall: at(1), document: null, working: [] };
    await m.show({
      origin: FAR,
      server: { state: "on", url: FAR_URL, remote: true },
      logs: [
        // Each project counts its own calls: the same number is not the same call.
        { project: "Shop", agents: [agent], calls: [callOf({ id: 1, tool: "lint", time: at(3) })] },
        {
          project: "Bank",
          agents: [agent],
          calls: [
            callOf({ id: 2, tool: "get_tree", time: at(1) }),
            callOf({ id: 1, tool: "get_node", time: at(5) }),
          ],
        },
      ],
    });
    expect(m.rows(".od-agents-seen").map((row) => row.textContent)).toEqual([
      "claudeShop1 min ago",
      "claudeBank1 min ago",
    ]);
    await m.press("Recent calls");
    const said = m
      .rows(".od-agents-calls")
      .map((row) => row.querySelector(".od-agents-by")?.textContent);
    expect(said).toEqual(["Bank", "Shop", "Bank"]);
  });

  test("connects an agent to the server picked, and says how it goes with the dialog closed", async () => {
    const m = await opened();
    await m.pick(FAR);
    const server = { state: "on", url: FAR_URL, remote: true } as const;
    const logs = [{ project: "Shop", agents: [], calls: [] }];
    await m.show({ origin: FAR, server, logs });
    const watched = m.watched().length;
    await m.press("Connect an agent…");
    expect(m.dialog()?.textContent).toContain(FAR_URL);
    // It is the same server: nothing is asked again.
    expect(m.watched()).toHaveLength(watched);
    await m.press("Done");
    expect(m.watched()).toHaveLength(watched);
    const design = { name: "Card", path: "/Card.opendesign" };
    const setup = { client: "codex", project: "Shop", design, tells: true } as const;
    const rest = { read: null, candidates: [], missed: null };
    await m.show({ origin: FAR, server, logs, setup: { ...setup, ...rest } });
    expect(m.text()).toContain("Waiting for its first read of Card.");
    await m.press("Skip");
    expect(m.sent.at(-1)).toEqual({ type: "agent-setup", agent: null });
    const focused = m.container.ownerDocument.activeElement;
    expect(focused).toBe(m.container.querySelector(".od-settings"));
  });
});

test("durations", () => {
  expect([0, 340.4, 1234, 45_200].map(formatDuration)).toEqual(["0 ms", "340 ms", "1.2 s", "45 s"]);
});
