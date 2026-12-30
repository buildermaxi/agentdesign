import { describe, expect, test } from "bun:test";
import {
  AGENT_CLIENTS,
  type AgentCall,
  type AgentRead,
  type AgentSetup,
  type AgentsReport,
  connectSnippet,
  firstRequest,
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
  server: { state: "on", url: URL_ON, remote: false },
  bridge: BRIDGE,
  client: "claude-code",
  agents: [],
  calls: [],
  work: null,
  setup: null,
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
  /** The dialog that connects one more, over all of the page. */
  const dialog = () => e.container.querySelector<HTMLElement>('[role="dialog"]');
  const connect = async () => {
    const buttons = [...area.querySelectorAll<HTMLButtonElement>(".od-agents-foot button")];
    await click(buttons.find((button) => button.textContent === "Connect an agent"));
  };
  const snippet = () => dialog()?.querySelector(".od-connect-snippet pre")?.textContent;
  const copyButton = () =>
    dialog()?.querySelector<HTMLButtonElement>(".od-connect-snippet button") ?? null;
  /** Shows the snippet of the other way to connect. */
  const pickForm = async (form: string) => {
    await click(dialog()?.querySelector<HTMLElement>('[aria-label="How it connects"]'));
    await click(e.container.querySelector<HTMLElement>(`.od-popup [data-value="${form}"]`));
  };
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
  return {
    ...e,
    area,
    root,
    show,
    sentOf,
    dialog,
    connect,
    snippet,
    copyButton,
    pickForm,
    rows,
    press,
    item,
  };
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

  test("connects each client in both ways, from the address it is told", async () => {
    const a = agents();
    await a.show({});
    await a.connect();
    const segments = () => [...a.dialog()!.querySelectorAll<HTMLButtonElement>(".od-segment")];
    expect(segments()).toHaveLength(AGENT_CLIENTS.length);
    const at = { url: URL_ON, bridge: BRIDGE, remote: false };
    /* oxlint-disable no-await-in-loop -- one client after the other */
    for (const [index, client] of AGENT_CLIENTS.entries()) {
      await click(segments()[index]);
      await a.show({ client });
      expect(a.snippet()).toBe(connectSnippet(client, "http", at));
      await a.pickForm("stdio");
      expect(a.snippet()).toBe(connectSnippet(client, "stdio", at));
      await a.pickForm("http");
    }
    /* oxlint-enable no-await-in-loop */
    // The first shows already. The main process keeps the pick: each report says it.
    expect(a.sentOf("agents-client").map(({ client }) => client)).toEqual(AGENT_CLIENTS.slice(1));
    // Another address: the snippet follows.
    await a.show({
      client: "other",
      server: { state: "on", url: "http://127.0.0.1:9/mcp", remote: false },
    });
    expect(a.snippet()).toBe("http://127.0.0.1:9/mcp");
  });

  test("Copy names the snippet to the main process, and says what came of it for a moment", async () => {
    const a = agents();
    await a.show({});
    await a.connect();
    await a.pickForm("stdio");
    expect(a.copyButton()?.textContent).toBe("Copy");
    await click(a.copyButton());
    expect(a.sentOf("copy-snippet")).toEqual([
      { type: "copy-snippet", client: "claude-code", form: "stdio" },
    ]);
    a.deliver({ type: "snippet-copied", client: "claude-code", form: "stdio", ok: true });
    await settle();
    expect(a.copyButton()?.textContent).toBe("Copied");
    // It is said of that snippet alone.
    await a.pickForm("http");
    expect(a.copyButton()?.textContent).toBe("Copy");
    a.advance(COPIED_MS);
    await a.pickForm("stdio");
    expect(a.copyButton()?.textContent).toBe("Copy");
    a.deliver({ type: "snippet-copied", client: "claude-code", form: "stdio", ok: false });
    await settle();
    expect(a.copyButton()?.textContent).toBe("Not copied");
  });

  test("the dialog that connects one closes with Done or Escape, and the panel stays", async () => {
    const a = agents();
    await a.show({});
    for (const close of [
      () => a.press(a.dialog()!, "Escape"),
      () => a.dialog()!.querySelector<HTMLElement>("[data-autofocus]")!.click(),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one way after the other
      await a.connect();
      expect(a.dialog()?.contains(a.container.ownerDocument.activeElement)).toBe(true);
      close();
      // oxlint-disable-next-line no-await-in-loop -- one way after the other
      await settle();
      expect(a.dialog()).toBeNull();
      expect(a.root()).not.toBeNull();
    }
    expect(a.sentOf("run-action")).toEqual([]);
  });

  test("with the port taken, it says why and what to do, and gives no snippet", async () => {
    const a = agents();
    await a.show({ server: OFF });
    expect(a.root()?.textContent).toContain(OFF.message);
    expect(a.root()?.textContent).not.toContain("Connect an agent");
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
        { name: "cursor", lastCall, document: wallet, working: [] },
      ],
    });
    const [claude, codex, idle] = a.rows("Connected agents");
    expect(claude?.textContent).toContain("claude-code");
    expect(claude?.textContent).toContain("5 min ago");
    expect(claude?.textContent).toContain("Editing Wallet, Card");
    expect(idle?.textContent).toContain("Last in Wallet");
    expect(codex?.textContent).not.toContain("Last in");
    expect(codex?.textContent).not.toContain("Editing");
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
    expect(rows[0]?.textContent).toContain("Running");
    expect(rows[1]?.textContent).toContain("Failed · 12 ms");
    expect(rows[1]?.textContent).toContain("Tool  not found");
    expect(rows[2]?.textContent).toContain("unknown-node No node x.");
    expect(rows[3]?.textContent).toContain("12 ms");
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
    a.press(a.root()!.querySelector("button")!, "Delete");
    a.press(a.root()!.querySelector("button")!, "Enter");
    expect(reached).toBe(0);
    // The window's shortcuts do.
    a.press(a.root()!.querySelector("button")!, "k", { ctrlKey: true });
    expect(reached).toBe(1);
    a.press(a.root()!.querySelector("button")!, "Escape");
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

const read = (partial: Partial<AgentRead> = {}): AgentRead => ({
  call: 7,
  agent: "claude-code",
  tool: "get_tree",
  time: new Date(0).toISOString(),
  ...partial,
});
const cardIn = (area: Element | null) => area?.querySelector<HTMLElement>(".od-setup") ?? null;
const buttonIn = (area: Element | null, text: string) =>
  [...(area?.querySelectorAll("button") ?? [])].find((one) => one.textContent === text);

describe("an agent being connected (#32)", () => {
  const CARD = { name: "Card", path: "/d/Card.opendesign" };
  const SETUP: AgentSetup = {
    client: "claude-code",
    project: "This computer",
    design: CARD,
    tells: true,
    read: null,
    candidates: [],
    missed: null,
  };
  test("the dialog says what to ask it once a snippet is copied, and copies that", async () => {
    const a = agents();
    await a.show({});
    await a.connect();
    expect(cardIn(a.dialog())).toBeNull();
    await a.show({ setup: SETUP });
    const card = cardIn(a.dialog());
    expect(card?.querySelector("pre")?.textContent).toBe(firstRequest(CARD));
    expect(card?.textContent).toContain("Start a new session of Claude Code");
    expect(card?.textContent).toContain("Waiting for its first read of Card.");
    await click(card?.querySelector(".od-connect-snippet button"));
    expect(a.sentOf("copy-snippet")).toEqual([
      { type: "copy-snippet", client: "claude-code", form: "request" },
    ]);
    a.deliver({ type: "snippet-copied", client: "claude-code", form: "request", ok: true });
    await settle();
    expect(card?.querySelector(".od-connect-snippet button")?.textContent).toBe("Copied");
    // The snippet itself was not copied now.
    expect(a.copyButton()?.textContent).toBe("Copy");
    // Another client is another connection.
    await a.show({ setup: SETUP, client: "codex" });
    expect(cardIn(a.dialog())).toBeNull();
  });

  test("the panel follows it with the dialog closed, and Skip ends that, the keys kept", async () => {
    const a = agents();
    await a.show({ setup: SETUP });
    expect(cardIn(a.root())?.dataset.state).toBe("waiting");
    const skip = buttonIn(cardIn(a.root()), "Skip");
    skip!.focus();
    await click(skip);
    expect(a.sentOf("agent-setup")).toEqual([{ type: "agent-setup", agent: null }]);
    await a.show({});
    expect(cardIn(a.root())).toBeNull();
    expect(a.container.ownerDocument.activeElement).toBe(a.root());
  });

  test("what is no read of the design is said, never as its end", async () => {
    const a = agents();
    const said = async (setup: Partial<AgentSetup>) => {
      await a.show({ setup: { ...SETUP, ...setup } });
      expect(cardIn(a.root())?.dataset.state).toBe("waiting");
      return cardIn(a.root())?.textContent;
    };
    const agent = "claude-code";
    expect(await said({ missed: { kind: "called", agent } })).toContain(
      "claude-code is connected, and has read nothing of Card yet.",
    );
    expect(await said({ missed: { kind: "elsewhere", agent, name: "Home" } })).toContain(
      "claude-code read Home, not Card",
    );
    expect(await said({ missed: { kind: "failed", agent, message: "Which file?" } })).toContain(
      "A call of claude-code failed: Which file?",
    );
    expect(await said({ design: null })).toContain("Open the design it should read first");
    expect(await said({ tells: false })).toContain("does not say what agents read");
  });

  test("a read by one that may be another is for the person to say", async () => {
    const a = agents();
    const candidates = [read(), read({ call: 5, agent: "codex-mcp-client" })];
    await a.show({ setup: { ...SETUP, candidates } });
    const rows = [...(a.root()?.querySelectorAll(".od-setup-reads li") ?? [])];
    expect(rows.map((row) => row.querySelector(".od-agents-name")?.textContent)).toEqual([
      "claude-code",
      "codex-mcp-client",
    ]);
    await click(rows[1]?.querySelector("button"));
    expect(a.sentOf("agent-setup")).toEqual([{ type: "agent-setup", agent: "codex-mcp-client" }]);
  });

  test("one that reads again leaves its button where it is, the keys on it", async () => {
    const a = agents();
    await a.show({ setup: { ...SETUP, candidates: [read()] } });
    const yes = a.root()?.querySelector<HTMLElement>(".od-setup-reads button");
    yes!.focus();
    await a.show({ setup: { ...SETUP, candidates: [read({ call: 8 })] } });
    expect(a.container.ownerDocument.activeElement).toBe(yes!);
    expect(yes!.isConnected).toBe(true);
  });

  test("its first read shows the agent, the project, the file and the time, and moves nothing", async () => {
    const a = agents();
    await a.show({ setup: SETUP });
    const before = a.container.querySelector(".od-document")?.outerHTML;
    const sent = a.sent.length;
    const project = "Shop, on design.example.com";
    await a.show({ setup: { ...SETUP, project, read: read() } });
    const card = cardIn(a.root());
    expect(card?.dataset.state).toBe("done");
    const facts = [...card!.querySelectorAll("dd")].map((each) => each.textContent);
    expect(facts.slice(0, 3)).toEqual(["claude-code", project, "Card"]);
    expect(card?.querySelector("time")?.dateTime).toBe(new Date(0).toISOString());
    expect(card?.querySelectorAll("dd")[2]?.title).toBe(CARD.path);
    expect(a.container.querySelector(".od-document")?.outerHTML).toBe(before!);
    expect(a.sent).toHaveLength(sent);
    await click(buttonIn(card, "Dismiss"));
    expect(a.sentOf("agent-setup")).toEqual([{ type: "agent-setup", agent: null }]);
  });

  test("for a server elsewhere, the dialog says where the token comes from, and has none", async () => {
    const a = agents();
    const url = "https://design.example.com/mcp";
    await a.show({ server: { state: "on", url, remote: true } });
    await a.connect();
    expect(a.dialog()?.textContent).toContain("agentdesign invite <name> --agent");
    expect(a.dialog()?.textContent).toContain("A person's link or code is not for an agent.");
    expect(a.snippet()).toContain("${AGENTDESIGN_TOKEN}");
    expect(a.dialog()?.textContent).not.toContain("have the client send the header");
    // The bare address says nothing of the token: the note does.
    await a.show({ server: { state: "on", url, remote: true }, client: "other" });
    expect(a.snippet()).toBe(url);
    expect(a.dialog()?.textContent).toContain("send the header Authorization: Bearer <token>");
    expect(a.dialog()?.textContent).toContain("often ${AGENTDESIGN_TOKEN}");
    await a.pickForm("stdio");
    expect(a.dialog()?.textContent).toContain("a file only you can read");
    await a.show({});
    expect(a.dialog()?.textContent).not.toContain("agentdesign invite");
  });
});

test("durations", () => {
  expect([0, 340.4, 1234, 45_200].map(formatDuration)).toEqual(["0 ms", "340 ms", "1.2 s", "45 s"]);
});
