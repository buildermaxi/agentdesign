import { describe, expect, test } from "bun:test";
import {
  AGENT_CLIENTS,
  type AgentRead,
  type AgentSetup,
  connectSnippet,
  firstRequest,
  type McpReport,
  type RendererMessage,
} from "@opendesign/core";
import { COPIED_MS } from "../src/app.ts";
import { settle } from "./helpers.ts";
import { MCP, MCP_URL } from "./mcp.ts";
import { editorOn } from "./renderer.ts";

const OFF = {
  state: "off",
  reason: "port-taken",
  message: "The MCP server is off: port 7431 on 127.0.0.1 is already in use.",
} as const;

async function click(element: HTMLElement | null | undefined): Promise<void> {
  element!.click();
  await settle();
}

/** The dialog over a design, as its main process has the page show it. */
async function connecting(report: Partial<McpReport> = {}) {
  const e = editorOn();
  const dialog = () => e.container.querySelector<HTMLElement>('[role="dialog"]');
  const show = async (partial: Partial<McpReport> = {}) => {
    e.deliver({ type: "mcp", report: { ...MCP, ...partial } });
    await settle();
  };
  const sentOf = <T extends RendererMessage["type"]>(type: T) =>
    e.sent.filter(
      (message): message is Extract<RendererMessage, { type: T }> => message.type === type,
    );
  const snippet = () => dialog()?.querySelector(".od-connect-snippet pre")?.textContent;
  const copyButton = () =>
    dialog()?.querySelector<HTMLButtonElement>(".od-connect-snippet button") ?? null;
  /** Shows the snippet of the other way to connect. */
  const pickForm = async (form: string) => {
    await click(dialog()?.querySelector<HTMLElement>('[aria-label="How it connects"]'));
    await click(e.container.querySelector<HTMLElement>(`.od-popup [data-value="${form}"]`));
  };
  const card = () => dialog()?.querySelector<HTMLElement>(".od-setup") ?? null;
  const button = (text: string) =>
    [...(dialog()?.querySelectorAll("button") ?? [])].find((one) => one.textContent === text);
  const escape = () =>
    dialog()!.dispatchEvent(
      new e.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event,
    );
  e.deliver({ type: "connect-agent" });
  await show(report);
  return { ...e, dialog, show, sentOf, snippet, copyButton, pickForm, card, button, escape };
}

describe("the dialog that connects an agent", () => {
  test("asks for the server of what shows while it is open, and gives the keys back", async () => {
    const e = editorOn();
    const focused = () => e.container.ownerDocument.activeElement;
    const before = focused();
    // What comes with nothing open to show it is not kept.
    e.deliver({ type: "mcp", report: MCP });
    await settle();
    expect(e.container.querySelector('[role="dialog"]')).toBeNull();
    const a = await connecting();
    expect(a.sentOf("mcp-watch")).toEqual([{ type: "mcp-watch", of: "here" }]);
    expect(a.dialog()?.contains(a.container.ownerDocument.activeElement)).toBe(true);
    a.escape();
    await settle();
    expect(a.dialog()).toBeNull();
    expect(a.sentOf("mcp-watch").at(-1)).toEqual({ type: "mcp-watch", of: null });
    expect(focused()).toBe(before);
    a.deliver({ type: "connect-agent" });
    await a.show();
    await click(a.button("Done"));
    expect(a.dialog()).toBeNull();
  });

  test("connects each client in both ways, from the address it is told", async () => {
    const a = await connecting();
    const segments = () => [...a.dialog()!.querySelectorAll<HTMLButtonElement>(".od-segment")];
    expect(segments()).toHaveLength(AGENT_CLIENTS.length);
    const at = { url: MCP_URL, bridge: MCP.bridge, remote: false };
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
    const a = await connecting();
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

  test("says that the bridge needs Node, which agentdesign does not bring, there alone", async () => {
    const a = await connecting();
    expect(a.dialog()?.textContent).not.toContain("Node 24");
    await a.pickForm("stdio");
    expect(a.dialog()?.textContent).toContain("The bridge runs on Node 24 or later");
  });

  test("with the server off, or not there yet, says why, and gives no snippet", async () => {
    const a = await connecting({ server: OFF });
    expect(a.dialog()?.textContent).toContain(OFF.message);
    expect(a.snippet()).toBeUndefined();
    await a.show({ server: { state: "waiting", message: "It is starting." } });
    expect(a.dialog()?.textContent).toContain("It is starting.");
    await a.show();
    expect(a.snippet()).toContain(MCP_URL);
  });
});

const read = (partial: Partial<AgentRead> = {}): AgentRead => ({
  call: 7,
  agent: "claude-code",
  tool: "get_tree",
  time: new Date(0).toISOString(),
  ...partial,
});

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
    const a = await connecting();
    expect(a.card()).toBeNull();
    await a.show({ setup: SETUP });
    const card = a.card();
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
    expect(a.card()).toBeNull();
  });

  test("Skip ends it, the keys kept in the dialog", async () => {
    const a = await connecting({ setup: SETUP });
    expect(a.card()?.dataset.state).toBe("waiting");
    const skip = a.button("Skip");
    skip!.focus();
    await click(skip);
    expect(a.sentOf("agent-setup")).toEqual([{ type: "agent-setup", agent: null }]);
    await a.show({});
    expect(a.card()).toBeNull();
    expect(a.dialog()?.contains(a.container.ownerDocument.activeElement)).toBe(true);
  });

  test("what is no read of the design is said, never as its end", async () => {
    const a = await connecting();
    const said = async (setup: Partial<AgentSetup>) => {
      await a.show({ setup: { ...SETUP, ...setup } });
      expect(a.card()?.dataset.state).toBe("waiting");
      return a.card()?.textContent;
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
    const a = await connecting();
    const candidates = [read(), read({ call: 5, agent: "codex-mcp-client" })];
    await a.show({ setup: { ...SETUP, candidates } });
    const rows = [...(a.dialog()?.querySelectorAll(".od-setup-reads li") ?? [])];
    expect(rows.map((row) => row.querySelector(".od-agents-name")?.textContent)).toEqual([
      "claude-code",
      "codex-mcp-client",
    ]);
    await click(rows[1]?.querySelector("button"));
    expect(a.sentOf("agent-setup")).toEqual([{ type: "agent-setup", agent: "codex-mcp-client" }]);
  });

  test("one that reads again leaves its button where it is, the keys on it", async () => {
    const a = await connecting({ setup: { ...SETUP, candidates: [read()] } });
    const yes = a.dialog()?.querySelector<HTMLElement>(".od-setup-reads button");
    yes!.focus();
    await a.show({ setup: { ...SETUP, candidates: [read({ call: 8 })] } });
    expect(a.container.ownerDocument.activeElement).toBe(yes!);
    expect(yes!.isConnected).toBe(true);
  });

  test("its first read shows the agent, the project, the file and the time, and moves nothing", async () => {
    const a = await connecting({ setup: SETUP });
    const before = a.container.querySelector(".od-document")?.outerHTML;
    const sent = a.sent.length;
    const project = "Shop, on design.example.com";
    await a.show({ setup: { ...SETUP, project, read: read() } });
    const card = a.card();
    expect(card?.dataset.state).toBe("done");
    const facts = [...card!.querySelectorAll("dd")].map((each) => each.textContent);
    expect(facts.slice(0, 3)).toEqual(["claude-code", project, "Card"]);
    expect(card?.querySelector("time")?.dateTime).toBe(new Date(0).toISOString());
    expect(card?.querySelectorAll("dd")[2]?.title).toBe(CARD.path);
    expect(a.container.querySelector(".od-document")?.outerHTML).toBe(before!);
    expect(a.sent).toHaveLength(sent);
    await click(a.button("Dismiss"));
    expect(a.sentOf("agent-setup")).toEqual([{ type: "agent-setup", agent: null }]);
  });

  test("for a server elsewhere, the dialog says where the token comes from, and has none", async () => {
    const a = await connecting();
    const url = "https://design.example.com/mcp";
    await a.show({ server: { state: "on", url, remote: true } });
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

  test("with no design to read, one is chosen from Home, where this goes on", async () => {
    const a = await connecting({ setup: { ...SETUP, design: null } });
    await click(a.button("Choose a design"));
    expect(a.dialog()).toBeNull();
    // Of the server of the dialog, so said before it is shown no more.
    const said = a.sent.filter(({ type }) => type === "choose-design" || type === "mcp-watch");
    expect(said.slice(-2)).toEqual([{ type: "choose-design" }, { type: "mcp-watch", of: null }]);
    // It stays the one being connected.
    expect(a.sentOf("agent-setup")).toEqual([]);
    a.deliver({ type: "connect-agent" });
    await a.show({ setup: SETUP });
    expect(a.card()?.textContent).toContain("Waiting for its first read of Card.");
  });

  test("a server elsewhere with nothing open says how to have it followed", async () => {
    const server = { state: "on", url: "https://design.example.com/mcp", remote: true } as const;
    const origin = "https://design.example.com";
    const a = await connecting({ origin, server, logs: [] });
    expect(a.dialog()?.textContent).toContain("Open a project of this server in Home first");
    await a.show({ origin, server });
    expect(a.dialog()?.textContent).toContain("this follows the agent until it has read");
  });
});
