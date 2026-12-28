import { describe, expect, test } from "bun:test";
import {
  AGENT_CLIENTS,
  type AgentCall,
  type AgentsReport,
  connectSnippet,
  type RendererMessage,
} from "@opendesign/core";
import { formatDuration } from "../src/agents-panel.tsx";
import { COPIED_MS } from "../src/app.ts";
import { settle } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

const URL_ON = "http://127.0.0.1:50123/mcp";
const BRIDGE = "/opt/agentdesign/mcp.mjs";
const OFF = {
  state: "off",
  reason: "port-taken",
  message: "The MCP server is off: port 7431 on 127.0.0.1 is already in use.",
} as const;
const call = (partial: Partial<AgentCall> = {}): AgentCall => ({
  id: 1,
  tool: "get_tree",
  agent: "claude-code",
  time: new Date(0).toISOString(),
  duration: 12,
  failure: null,
  ...partial,
});
const REPORT: AgentsReport = {
  server: { state: "on", url: URL_ON },
  bridge: BRIDGE,
  client: "claude-code",
  agents: [],
  calls: [],
};

async function click(element: HTMLElement | null | undefined): Promise<void> {
  element!.click();
  await settle();
}

function agents() {
  const e = editorOn();
  const area = e.container.querySelector<HTMLElement>(".od-agents-area")!;
  const root = () => area.querySelector<HTMLElement>(".od-agents");
  const show = async (report: Partial<AgentsReport> | null, focus = false) => {
    const content = report === null ? null : { ...REPORT, ...report };
    e.deliver({ type: "agents", report: content, focus });
    await settle();
  };
  const sentOf = <T extends RendererMessage["type"]>(type: T) =>
    e.sent.filter(
      (message): message is Extract<RendererMessage, { type: T }> => message.type === type,
    );
  const copyButtons = () => [
    ...area.querySelectorAll<HTMLButtonElement>(".od-agents-snippet button"),
  ];
  const snippets = () =>
    [...area.querySelectorAll(".od-agents-snippet pre")].map((pre) => pre.textContent);
  const rows = (label: string) => [
    ...area.querySelectorAll<HTMLElement>(`[aria-label="${label}"] > li`),
  ];
  const press = (target: Element, key: string, init: { ctrlKey?: boolean } = {}) =>
    target.dispatchEvent(
      new e.window.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...init,
      }) as unknown as Event,
    );
  const item = () => e.container.querySelector<HTMLButtonElement>(".od-agents-item");
  return { ...e, area, root, show, sentOf, copyButtons, snippets, rows, press, item };
}

describe("the top bar's Agents item", () => {
  test("says the server is on and where, and asks the main process for the panel", async () => {
    const a = agents();
    expect(a.item()).toBeNull();
    a.deliver({ type: "agents-status", status: { server: REPORT.server, open: false } });
    await settle();
    expect(a.item()?.textContent).toBe("Agents");
    expect(a.item()?.title).toContain(URL_ON);
    expect(a.item()?.querySelector<HTMLElement>(".od-agents-dot")?.dataset.state).toBe("on");
    expect(a.item()?.getAttribute("aria-expanded")).toBe("false");
    await click(a.item());
    expect(a.sentOf("run-action")).toEqual([{ type: "run-action", action: "agents" }]);
    a.deliver({ type: "agents-status", status: { server: REPORT.server, open: true } });
    await settle();
    expect(a.item()?.getAttribute("aria-expanded")).toBe("true");
  });

  test("says in words that the port is taken, or that the server is off", async () => {
    const a = agents();
    a.deliver({ type: "agents-status", status: { server: OFF, open: false } });
    await settle();
    expect(a.item()?.textContent).toContain("port taken");
    expect(a.item()?.title).toBe(OFF.message);
    expect(a.item()?.querySelector<HTMLElement>(".od-agents-dot")?.dataset.state).toBe("off");
    a.deliver({
      type: "agents-status",
      status: { server: { ...OFF, reason: "failed" }, open: false },
    });
    await settle();
    expect(a.item()?.textContent).toContain("off");
  });
});

describe("the Agents panel", () => {
  test("shows while the main process sends a report, over the document", async () => {
    const a = agents();
    expect(a.area.hidden).toBe(true);
    await a.show({});
    expect(a.area.hidden).toBe(false);
    expect(a.root()?.textContent).toContain(URL_ON);
    expect(a.root()?.textContent).toContain("No agent has called a tool since the app started.");
    expect(a.container.querySelector(".od-document")?.hasAttribute("hidden")).toBe(false);
    await a.show(null);
    expect(a.area.hidden).toBe(true);
    expect(a.root()).toBeNull();
  });

  test("gives each client both snippets, from the address it is told", async () => {
    const a = agents();
    await a.show({});
    const segments = () => [...a.area.querySelectorAll<HTMLButtonElement>(".od-segment")];
    expect(segments()).toHaveLength(AGENT_CLIENTS.length);
    for (const [index, client] of AGENT_CLIENTS.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- one client after the other
      await click(segments()[index]);
      // oxlint-disable-next-line no-await-in-loop -- one client after the other
      await a.show({ client });
      const at = { url: URL_ON, bridge: BRIDGE };
      expect(a.snippets()).toEqual([
        connectSnippet(client, "http", at),
        connectSnippet(client, "stdio", at),
      ]);
    }
    // The first shows already. The main process keeps the pick: each report says it.
    expect(a.sentOf("agents-client").map(({ client }) => client)).toEqual(AGENT_CLIENTS.slice(1));
    // Another address: the snippets follow.
    await a.show({ client: "other", server: { state: "on", url: "http://127.0.0.1:9/mcp" } });
    expect(a.snippets()[0]).toBe("http://127.0.0.1:9/mcp");
  });

  test("Copy names the snippet to the main process, and says what came of it for a moment", async () => {
    const a = agents();
    await a.show({});
    expect(a.copyButtons().map((button) => button.textContent)).toEqual(["Copy", "Copy"]);
    await click(a.copyButtons()[1]);
    expect(a.sentOf("copy-snippet")).toEqual([
      { type: "copy-snippet", client: "claude-code", form: "stdio" },
    ]);
    a.deliver({ type: "snippet-copied", client: "claude-code", form: "stdio", ok: true });
    await settle();
    expect(a.copyButtons().map((button) => button.textContent)).toEqual(["Copy", "Copied"]);
    a.advance(COPIED_MS);
    await settle();
    expect(a.copyButtons().map((button) => button.textContent)).toEqual(["Copy", "Copy"]);
    a.deliver({ type: "snippet-copied", client: "claude-code", form: "http", ok: false });
    await settle();
    expect(a.copyButtons()[0]?.textContent).toBe("Not copied");
  });

  test("with the port taken, it says why and what to do, and gives no snippet", async () => {
    const a = agents();
    await a.show({ server: OFF });
    expect(a.root()?.textContent).toContain(OFF.message);
    expect(a.snippets()).toEqual([]);
    expect(a.root()?.textContent).toContain("No agent can connect while the server is off.");
  });

  test("lists the agents: their last call, their document, where they work", async () => {
    const a = agents();
    const wallet = { name: "Wallet", path: "/d/Wallet.opendesign" };
    const card = { name: "Card", path: "/d/Card.opendesign" };
    const lastCall = new Date(a.now() - 5 * 60_000).toISOString();
    await a.show({
      agents: [
        { name: "claude-code", lastCall, document: wallet, working: [wallet, card] },
        { name: "codex", lastCall, document: null, working: [] },
      ],
    });
    const [claude, codex] = a.rows("Connected agents");
    expect(claude?.textContent).toContain("claude-code");
    expect(claude?.textContent).toContain("5 min ago");
    expect(claude?.textContent).toContain("Last in Wallet");
    expect(claude?.textContent).toContain("Working on Wallet, Card");
    expect(codex?.textContent).not.toContain("Last in");
    expect(codex?.textContent).not.toContain("Working on");
  });

  test("lists the calls: how long they took, why they failed, those that run", async () => {
    const a = agents();
    await a.show({
      calls: [
        call({ id: 4, tool: "wait_for_changes", duration: null }),
        call({ id: 3, tool: "", failure: { reason: null, message: "Tool  not found" } }),
        call({ id: 2, tool: "lint", failure: { reason: "unknown-node", message: "No node x." } }),
        call(),
      ],
    });
    const rows = a.rows("Tool calls, the newest first");
    expect(rows.map((row) => row.dataset.state)).toEqual(["running", "failed", "failed", "ok"]);
    expect(rows[0]?.textContent).toContain("running…");
    expect(rows[1]?.textContent).toContain("Tool  not found");
    expect(rows[2]?.textContent).toContain("unknown-node No node x.");
    expect(rows[3]?.textContent).toContain("ok · 12 ms");
  });

  test("gets the keys when the human opens it, and not when it follows a tab", async () => {
    const a = agents();
    await a.show({});
    expect(a.area.contains(a.container.ownerDocument.activeElement)).toBe(false);
    await a.show({}, true);
    expect(a.container.ownerDocument.activeElement).toBe(a.root());
  });

  test("Escape closes it; its other keys never reach the canvas", async () => {
    const a = agents();
    await a.show({}, true);
    let reached = 0;
    a.window.addEventListener("keydown", () => reached++);
    a.press(a.copyButtons()[0]!, "Delete");
    a.press(a.copyButtons()[0]!, "Enter");
    expect(reached).toBe(0);
    // The window's shortcuts do.
    a.press(a.copyButtons()[0]!, "k", { ctrlKey: true });
    expect(reached).toBe(1);
    a.press(a.copyButtons()[0]!, "Escape");
    expect(reached).toBe(1);
    expect(a.sentOf("run-action")).toEqual([{ type: "run-action", action: "agents" }]);
  });

  test("over the Library screen, Escape closes the one with the focus", async () => {
    const a = agents();
    a.menu("image-library");
    await settle();
    await a.show({}, true);
    a.press(a.root()!, "Escape");
    expect(a.sentOf("run-action")).toEqual([{ type: "run-action", action: "agents" }]);
    expect(a.container.querySelector(".od-library")).not.toBeNull();
    await a.show(null);
    a.press(a.container.querySelector(".od-library")!, "Escape");
    await settle();
    expect(a.container.querySelector(".od-library")).toBeNull();
  });
});

test("durations", () => {
  expect([0, 340.4, 1234, 45_200].map(formatDuration)).toEqual(["0 ms", "340 ms", "1.2 s", "45 s"]);
});
