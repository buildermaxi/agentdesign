import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { BUILD_VERSION } from "@opendesign/core";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { connect as connectTo, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort } from "../../../scripts/free-port.ts";
import {
  APP_RETRY_MS,
  createMemoryAssetStore,
  createTransactions,
  type DocumentHost,
  FALLBACK_AGENT_ID,
  NOT_RUN,
  notRunningInstructions,
  type RunningMcpServer,
  SERVER_INSTRUCTIONS,
  singleDocument,
  startMcpServer,
  type ToolServices,
} from "../src/index.ts";
import {
  connect,
  fakeRenderer,
  memoryFixture,
  output,
  recordingHost,
  toolError,
  type ToolResult,
} from "./helpers.ts";

const BRIDGE = join(import.meta.dir, "../src/stdio-main.ts");
type Era = "modern" | "legacy";
const ERAS: Era[] = ["modern", "legacy"];

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

/** Starts the app's HTTP server on `port` (`0`: a free one) with `services`. */
async function serve(services: ToolServices, port = 0): Promise<RunningMcpServer> {
  const started = await startMcpServer({ services, port });
  if (!started.ok) throw new Error(started.message);
  let closed = false;
  const server = {
    url: started.url,
    async close() {
      if (closed) return;
      closed = true;
      await started.close();
    },
  };
  cleanup.push(() => server.close());
  return server;
}

/**
 * The SDK's client, connected over stdio to the bridge as a subprocess relaying to `url`. Counts
 * the `list_changed` notifications it gets, of the tools and of the prompts. `build`: what makes it
 * another build than this one.
 */
async function bridged(
  url: string,
  name: string,
  era: Era,
  build: readonly string[] = [],
  headers: readonly string[] = [],
) {
  let listChanged = 0;
  let promptsChanged = 0;
  const client = new Client(
    { name, version: "1.0.0" },
    {
      ...(era === "modern" ? { versionNegotiation: { mode: "auto" } } : {}),
      // Counted as they come: by default the client keeps one for 300 ms, past the answers that follow it.
      listChanged: {
        tools: { autoRefresh: false, debounceMs: 0, onChanged: () => (listChanged += 1) },
        prompts: { autoRefresh: false, debounceMs: 0, onChanged: () => (promptsChanged += 1) },
      },
    },
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...build, BRIDGE, "--url", url, ...headers],
    stderr: "pipe",
  });
  // Drained so the bridge never blocks on a full pipe; what it logs is not under test here.
  transport.stderr?.on("data", () => {});
  await client.connect(transport);
  cleanup.push(() => client.close());
  return {
    client,
    listChanged: () => listChanged,
    promptsChanged: () => promptsChanged,
    call: async (tool: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name: tool, arguments: args })) as ToolResult,
  };
}

async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting.");
    // oxlint-disable-next-line no-await-in-loop -- each look waits for the one before
    await Bun.sleep(20);
  }
}

describe.each(ERAS)("a %s client over stdio", (era) => {
  test("is told the build of the bridge, and that of the server when it is another", async () => {
    const direct = await connect(memoryFixture().host, { name: "http-agent" });
    cleanup.push(() => direct.close());
    expect(direct.client.getServerVersion()).toMatchObject({ version: BUILD_VERSION });
    const same = await bridged(direct.server.url, "same", era);
    expect(same.client.getServerVersion()).toMatchObject({ version: BUILD_VERSION });
    const older = ["--define", 'AGENTDESIGN_BUILD="0.0.9"'];
    const other = await bridged(direct.server.url, "other", era, older);
    expect(other.client.getServerVersion()).toMatchObject({ version: "0.0.9" });
    const said = other.client.getInstructions() ?? "";
    expect(said.startsWith(SERVER_INSTRUCTIONS)).toBe(true);
    expect(said).toContain(
      `This bridge is agentdesign 0.0.9, and the server it relays to is ${BUILD_VERSION}.`,
    );
  });

  test("gets the app's tool list and instructions, and writes under its own name", async () => {
    const { host: inner } = memoryFixture();
    const { host, authors } = recordingHost(inner);
    const { renderer } = fakeRenderer();
    const direct = await connect(host, { name: "http-agent", renderer });
    cleanup.push(() => direct.close());
    const agent = await bridged(direct.server.url, "stdio-agent", era);

    expect(agent.client.getInstructions()).toStartWith(SERVER_INSTRUCTIONS);
    expect(agent.client.getInstructions()).toBe(direct.client.getInstructions() as string);
    const overHttp = await direct.client.listTools();
    const overStdio = await agent.client.listTools();
    expect(overStdio.tools).toEqual(overHttp.tools);
    expect(overStdio.tools.map((tool) => tool.name)).toContain("screenshot");

    const { pageId } = output<{ pageId: string }>(await agent.call("create_page", { name: "P" }));
    output(await direct.call("create_artboard", { pageId, name: "B", width: 10, height: 10 }));
    expect(authors).toEqual([
      { name: "createPage", author: { kind: "agent", id: "stdio-agent" } },
      { name: "createArtboard", author: { kind: "agent", id: "http-agent" } },
    ]);
  });

  test("rolls back, when its agent goes away, the transactions it began and left open (#73)", async () => {
    const { host, session } = memoryFixture();
    const transactions = createTransactions();
    const direct = await connect(host, { name: "stdio-agent", transactions });
    cleanup.push(() => direct.close());
    // Another client's transaction stays: the bridge rolls back only the ones it began.
    const twin = await connect(host, { name: "twin", transactions });
    cleanup.push(() => twin.close());
    const kept = output<{ transactionId: string }>(await twin.call("begin_transaction"));
    const agent = await bridged(direct.server.url, "stdio-agent", era);
    const committed = output<{ transactionId: string }>(await agent.call("begin_transaction"));
    output(
      await agent.call("create_page", { name: "Kept", transactionId: committed.transactionId }),
    );
    output(await agent.call("commit_transaction", { transactionId: committed.transactionId }));
    const left = output<{ transactionId: string }>(await agent.call("begin_transaction"));
    output(await agent.call("create_page", { name: "Dropped", transactionId: left.transactionId }));
    expect(transactions.openCount).toBe(2);
    await agent.client.close();
    await waitFor(() => transactions.openCount === 1);
    expect(
      toolError(await direct.call("get_tree", { transactionId: left.transactionId })),
    ).toMatchObject({
      reason: "transaction-ended",
      ended: "rolled-back",
    });
    output(await twin.call("get_transaction_diff", { transactionId: kept.transactionId }));
    const pages = Object.values(session.document.pages).map((page) => page.name);
    expect(pages).toContain("Kept");
    expect(pages).not.toContain("Dropped");
  });

  test("relays a result that carries an image, and a tool's error, unchanged", async () => {
    const { host } = memoryFixture();
    const { renderer } = fakeRenderer();
    const direct = await connect(host, { renderer });
    cleanup.push(() => direct.close());
    const agent = await bridged(direct.server.url, "stdio-agent", era);
    const { pageId } = output<{ pageId: string }>(await direct.call("create_page", { name: "P" }));
    const { nodeId } = output<{ nodeId: string }>(
      await direct.call("create_artboard", { pageId, name: "B", width: 390, height: 844 }),
    );

    const overHttp = await direct.call("screenshot", { nodeId, scale: 2 });
    const overStdio = await agent.call("screenshot", { nodeId, scale: 2 });
    expect(overStdio.content.map((block) => block.type)).toEqual(["text", "image"]);
    expect(overStdio).toEqual(overHttp);

    const missing = await agent.call("screenshot", { nodeId: "nope" });
    expect(missing).toEqual(await direct.call("screenshot", { nodeId: "nope" }));
    expect(toolError(missing).reason).toBe("unknown-node");
    // A JSON-RPC error from the app reaches the agent as one too.
    await expect(agent.call("no_such_tool")).rejects.toThrow("no_such_tool");
  });

  test("opens without the app, says to start it, and works once it is up, then again after it restarts", async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}/mcp`;
    const agent = await bridged(url, "stdio-agent", era);
    expect(agent.client.getInstructions()).toBe(notRunningInstructions(new URL(url)));

    // An empty list, not an error: some agents show a server whose list fails as broken.
    expect((await agent.client.listTools()).tools).toEqual([]);
    const down = toolError(await agent.call("create_page", { name: "P" }));
    expect(down).toMatchObject({ kind: "host", reason: "app-not-running" });
    expect(down.message).toContain("start the agentdesign app");
    expect(down.message).toContain(url);

    const { host: inner } = memoryFixture();
    const { host, authors } = recordingHost(inner);
    const app = await serve({ documents: singleDocument(host) }, port);
    // The agent was given the empty list: it is told once the app answers.
    await waitFor(() => agent.listChanged() === 1);
    expect((await agent.client.listTools()).tools.length).toBeGreaterThan(0);
    output(await agent.call("create_page", { name: "P" }));

    await app.close();
    // Sent before the bridge saw its connection close, a call may have been made for all it knows.
    expect(["app-not-running", "outcome-unknown"]).toContain(
      toolError(await agent.call("create_page", { name: "Q" })).reason,
    );
    expect(toolError(await agent.call("create_page", { name: "Q" })).reason).toBe(
      "app-not-running",
    );
    await serve({ documents: singleDocument(host) }, port);
    output(await agent.call("create_page", { name: "R" }));
    expect(authors.map(({ author }) => author)).toEqual([
      { kind: "agent", id: "stdio-agent" },
      { kind: "agent", id: "stdio-agent" },
    ]);
    // Only an empty list is followed by a notification.
    expect(agent.listChanged()).toBe(1);
  });

  test("gets the app's prompts and their text, unchanged, and its error for an unknown one (#176)", async () => {
    const direct = await connect(memoryFixture().host);
    cleanup.push(() => direct.close());
    const agent = await bridged(direct.server.url, "stdio-agent", era);
    const { prompts } = await agent.client.listPrompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual(["design-review", "port-a-screen"]);
    expect(prompts).toEqual((await direct.client.listPrompts()).prompts);
    const overStdio = await agent.client.getPrompt({ name: "design-review" });
    const overHttp = await direct.client.getPrompt({ name: "design-review" });
    expect(overStdio.messages).toEqual(overHttp.messages);
    expect(overStdio.description).toBe(overHttp.description as string);
    await expect(agent.client.getPrompt({ name: "nope" })).rejects.toThrow("nope");
  });

  test("without the app, lists no prompt, says to start it, then tells of the prompts once it is up", async () => {
    const port = await freePort();
    const agent = await bridged(`http://127.0.0.1:${port}/mcp`, "stdio-agent", era);
    expect((await agent.client.listPrompts()).prompts).toEqual([]);
    await expect(agent.client.getPrompt({ name: "design-review" })).rejects.toThrow(
      "start the agentdesign app",
    );
    await serve({ documents: singleDocument(memoryFixture().host) }, port);
    await waitFor(() => agent.promptsChanged() === 1);
    expect((await agent.client.listPrompts()).prompts).toHaveLength(2);
    // The agent never asked for the tools: it was given no empty list of them.
    expect(agent.listChanged()).toBe(0);
  });

  test("an agent given both lists empty that gets one again is still told of the other", async () => {
    const port = await freePort();
    const agent = await bridged(`http://127.0.0.1:${port}/mcp`, "stdio-agent", era);
    expect((await agent.client.listTools()).tools).toEqual([]);
    expect((await agent.client.listPrompts()).prompts).toEqual([]);
    await serve({ documents: singleDocument(memoryFixture().host) }, port);
    expect((await agent.client.listTools()).tools.length).toBeGreaterThan(0);
    // Of the tools, only when the bridge saw the app before that list, as it may on a busy machine.
    const told = agent.listChanged();
    expect(told).toBeLessThanOrEqual(1);
    await waitFor(() => agent.promptsChanged() === 1);
    expect(agent.listChanged()).toBe(told);
  });

  test("an agent that gets the list again before the app is noticed is not told twice", async () => {
    const port = await freePort();
    const agent = await bridged(`http://127.0.0.1:${port}/mcp`, "stdio-agent", era);
    expect((await agent.client.listTools()).tools).toEqual([]);
    const { host } = memoryFixture();
    await serve({ documents: singleDocument(host) }, port);
    expect((await agent.client.listTools()).tools.length).toBeGreaterThan(0);
    // Once, when the bridge saw the app first, as it may on a busy machine: never after the list.
    const told = agent.listChanged();
    expect(told).toBeLessThanOrEqual(1);
    await Bun.sleep(APP_RETRY_MS * 2);
    expect(agent.listChanged()).toBe(told);
  });
});

/** The bridge as a bare subprocess: what it writes to stdout, line by line. */
function spawnBridge(args: string[]) {
  const child = Bun.spawn([process.execPath, BRIDGE, ...args], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  cleanup.push(async () => {
    child.kill();
    await child.exited;
  });
  const lines: string[] = [];
  let buffered = "";
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk, { stream: true });
      const parts = buffered.split("\n");
      buffered = parts.pop() ?? "";
      lines.push(...parts);
    }
    if (buffered !== "") lines.push(buffered);
  })();
  return {
    child,
    lines,
    send(message: unknown) {
      void child.stdin.write(`${JSON.stringify(message)}\n`);
      void child.stdin.flush();
    },
    /** The parsed answer to request `id`, once it is on stdout. */
    async answer(id: number): Promise<Record<string, unknown>> {
      let found: Record<string, unknown> | undefined;
      await waitFor(() => {
        found = lines
          .map((line) => JSON.parse(line) as Record<string, unknown>)
          .find((message) => message.id === id);
        return found !== undefined;
      });
      return found as Record<string, unknown>;
    },
  };
}

const MODERN_ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

describe("the bridge process", () => {
  test("writes protocol messages only to stdout, app down or up, and exits when stdin closes", async () => {
    const port = await freePort();
    const url = `http://127.0.0.1:${port}/mcp`;
    const bridge = spawnBridge(["--url", url]);
    bridge.send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "raw-agent", version: "1" },
      },
    });
    expect(await bridge.answer(1)).toMatchObject({
      result: { instructions: notRunningInstructions(new URL(url)) },
    });
    bridge.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    bridge.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    expect(await bridge.answer(2)).toMatchObject({ result: { tools: [] } });
    bridge.send({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "create_page", arguments: { name: "P" } },
    });
    expect(await bridge.answer(3)).toMatchObject({ result: { isError: true } });

    const { host: inner } = memoryFixture();
    const { host, authors } = recordingHost(inner);
    await serve({ documents: singleDocument(host) }, port);
    bridge.send({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "create_page", arguments: { name: "P" } },
    });
    expect(await bridge.answer(4)).toMatchObject({
      result: { structuredContent: { pageId: "1-m" } },
    });
    expect(authors).toEqual([{ name: "createPage", author: { kind: "agent", id: "raw-agent" } }]);

    bridge.child.stdin.end();
    expect(await bridge.child.exited).toBe(0);
    expect(bridge.lines.length).toBeGreaterThan(0);
    for (const line of bridge.lines) expect(JSON.parse(line)).toMatchObject({ jsonrpc: "2.0" });
  });

  test("a modern request that declares no name writes as the fallback agent, not as the bridge", async () => {
    const { host: inner } = memoryFixture();
    const { host, authors } = recordingHost(inner);
    const app = await serve({ documents: singleDocument(host) });
    const bridge = spawnBridge(["--url", app.url]);
    bridge.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_page", arguments: { name: "P" }, _meta: MODERN_ENVELOPE },
    });
    expect(await bridge.answer(1)).toMatchObject({
      result: { structuredContent: { pageId: "1-m" } },
    });
    expect(authors).toEqual([
      { name: "createPage", author: { kind: "agent", id: FALLBACK_AGENT_ID } },
    ]);
  });

  test("refuses a command line it cannot use, on stderr", async () => {
    for (const args of [["--url", "not a url"], ["--url", "ftp://127.0.0.1/mcp"], ["--port"]]) {
      const run = Bun.spawnSync([process.execPath, BRIDGE, ...args], { stdin: "ignore" });
      expect(run.exitCode).toBe(2);
      expect(run.stdout.toString()).toBe("");
      expect(run.stderr.toString()).toContain("Usage: agentdesign mcp");
    }
  });

  test("sends the headers of its file with each request, never in clear to another machine", async () => {
    const folder = await mkdtemp(join(tmpdir(), "opendesign-bridge-"));
    cleanup.push(() => rm(folder, { recursive: true }));
    const [file, bad] = [join(folder, "headers"), join(folder, "bad")];
    await writeFile(
      file,
      "# the agent's\nAuthorization: Bearer secret-token\nX-Door: open\n" +
        "CF-Access-Client-Id: service-id.access\nCF-Access-Client-Secret: service-secret\n",
    );
    const sent: [string, string][][] = [];
    await writeFile(bad, "Authorization Bearer secret-token");
    const seen: (string | null)[][] = [];
    const door = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        seen.push([request.headers.get("authorization"), request.headers.get("x-door")]);
        sent.push([...request.headers]);
        const error = { code: -32000, message: "No valid credential." };
        return Response.json({ jsonrpc: "2.0", error, id: null }, { status: 401 });
      },
    });
    cleanup.push(() => door.stop(true));
    const bridge = spawnBridge(["--url", `http://127.0.0.1:${door.port}/mcp`, "--headers", file]);
    bridge.send({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_page", arguments: { name: "P" }, _meta: MODERN_ENVELOPE },
    });
    expect(await bridge.answer(1)).toMatchObject({ result: { isError: true } });
    // What the guide of 0.2.0 had for Cloudflare Access is sent to nobody.
    expect(JSON.stringify(sent)).not.toMatch(/cf-access|service-id|service-secret/i);
    // Each connection asks once with none, to see that it is the server.
    expect(seen[0]).toEqual([null, null]);
    const [bare, given] = [0, 1].map((at) => seen.filter((_, i) => i % 2 === at));
    expect(given!.length).toBeGreaterThan(0);
    for (const headers of bare!) expect(headers).toEqual([null, null]);
    for (const headers of given!) expect(headers).toEqual(["Bearer secret-token", "open"]);

    for (const [url, path, why] of [
      ["http://design.example.com/mcp", file, "needs an https URL"],
      ["https://design.example.com/mcp", bad, "line 1 is not"],
      ["https://design.example.com/mcp", join(folder, "none"), "could not be read"],
    ] as const) {
      const args = [process.execPath, BRIDGE, "--url", url, "--headers", path];
      const run = Bun.spawnSync(args, { stdin: "ignore" });
      expect(run.exitCode).toBe(2);
      expect(run.stderr.toString()).toContain(why);
      expect(run.stderr.toString()).not.toContain("secret-token");
    }
  });
});

const IN_FRONT = "asks for a sign-in or a check of its own";
const NOT_OURS = "is not the agentdesign server";
test.each([
  ["sends elsewhere", 302, "", IN_FRONT],
  ["refuses in its own page", 401, "<h1>Sign in</h1>", IN_FRONT],
  ["checks the browser", 403, "<h1>Just a moment...</h1>", IN_FRONT],
  ["is the answer", 200, "<h1>Sign in</h1>", NOT_OURS],
  ["has nothing there", 404, "<h1>Not found</h1>", NOT_OURS],
  ["fails", 503, "<h1>Try later</h1>", null],
])("another page that %s is told, and has none of the headers", async (_, status, body, why) => {
  const folder = await mkdtemp(join(tmpdir(), "opendesign-bridge-"));
  cleanup.push(() => rm(folder, { recursive: true }));
  const file = join(folder, "headers");
  await writeFile(file, "Authorization: Bearer secret-token\n");
  const seen: string[] = [];
  let followed = 0;
  const listen = (answer: () => Response) => {
    const made = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        seen.push(JSON.stringify([...request.headers]));
        return answer();
      },
    });
    cleanup.push(() => made.stop(true));
    return `http://127.0.0.1:${made.port}`;
  };
  const login = listen(() => (followed++, new Response("<h1>Sign in</h1>")));
  const front = listen(
    () => new Response(body, { status, headers: { location: `${login}/login` } }),
  );
  const bridge = spawnBridge(["--url", `${front}/mcp`, "--headers", file]);
  bridge.send({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "create_page", arguments: { name: "P" }, _meta: MODERN_ENVELOPE },
  });
  const { result } = (await bridge.answer(1)) as { result: ToolResult };
  const { reason, message } = toolError(result);
  expect(reason).toBe(why === null ? "app-not-running" : "request-refused");
  if (why !== null) expect(message).toContain(why);
  // Its own reason too, which the agent may act on.
  expect(message).toContain(body);
  if (why === IN_FRONT) expect(message).toContain("the server's owner removes it");
  expect(seen.length).toBeGreaterThan(0);
  expect(followed).toBe(0);
  expect(seen.join()).not.toMatch(/secret-token|authorization/i);
});

/** A TCP relay to the app at `url`, which `cut` stops: connections drop, new ones are refused. */
async function cuttable(url: string) {
  const app = new URL(url);
  const sockets = new Set<Socket>();
  let host = "";
  const relay = createServer((from) => {
    const to = connectTo(Number(app.port), app.hostname);
    sockets.add(from).add(to);
    // The app answers requests made to its own address only.
    from.on("data", (chunk) => {
      to.write(chunk.toString("latin1").replaceAll(`: ${host}`, `: ${app.host}`), "latin1");
    });
    to.on("data", (chunk) => from.write(chunk));
    from.on("error", () => to.destroy()).on("close", () => to.destroy());
    to.on("error", () => from.destroy()).on("close", () => from.destroy());
  });
  await new Promise<void>((resolve) => relay.listen(0, "127.0.0.1", resolve));
  const address = relay.address();
  if (typeof address !== "object" || address === null) throw new Error("No port.");
  host = `127.0.0.1:${address.port}`;
  const cut = () => {
    relay.close();
    for (const socket of sockets) socket.destroy();
  };
  cleanup.push(async () => cut());
  return { url: `http://${host}/mcp`, cut };
}

describe("an app that goes away while it answers (#263)", () => {
  test("leaves a call it made answered as unknown, and the next one as not running", async () => {
    const { host: inner } = memoryFixture();
    let made = 0;
    let onMade: (() => void) | null = null;
    const host: DocumentHost = {
      ...inner,
      execute: async (...args) => {
        const result = await inner.execute(...args);
        made += 1;
        onMade?.();
        return result;
      },
    };
    const app = await serve({ documents: singleDocument(host) });
    const line = await cuttable(app.url);
    const agent = await bridged(line.url, "stdio-agent", "modern");
    output(await agent.call("create_page", { name: "P" }));

    onMade = line.cut;
    const lost = toolError(await agent.call("create_page", { name: "Q" }));
    expect(lost).toMatchObject({ kind: "host", reason: "outcome-unknown" });
    expect(lost.message).toContain("may or may not have been done");
    // The bridge did not send it again by itself.
    expect(made).toBe(2);

    const down = toolError(await agent.call("create_page", { name: "R" }));
    expect(down).toMatchObject({ kind: "host", reason: "app-not-running" });
    expect(made).toBe(2);
  });
});

/**
 * What stands before an app elsewhere: it answers `status` while there is one, and else hands the
 * request on to `app`. `cut` has it answer that status once the app made the call. Without `keeps`, no
 * connection outlives its answer.
 */
function gateway(status: number | null, { keeps = true } = {}) {
  const state: {
    /** The headers of each request. */
    seen: Headers[];
    status: number | null;
    said: string;
    app: string;
    cut: number | null;
    calls: number;
  } = {
    seen: [],
    status,
    said: "No.",
    app: "",
    cut: null,
    calls: 0,
  };
  const door = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      state.seen.push(request.headers);
      if (state.status !== null) return new Response(state.said, { status: state.status });
      const body = await request.text();
      if (body.includes('"tools/call"')) state.calls += 1;
      const headers = new Headers(request.headers);
      headers.set("host", new URL(state.app).host);
      const { method } = request;
      const answer = await fetch(state.app, { method, headers, ...(body === "" ? {} : { body }) });
      if (state.cut === null) {
        if (!keeps) answer.headers.set("connection", "close");
        return answer;
      }
      await answer.text();
      return new Response("Gone.", { status: state.cut });
    },
  });
  cleanup.push(() => door.stop(true));
  return { url: `http://127.0.0.1:${door.port}/mcp`, state, stop: () => door.stop(true) };
}

/** A refusal in the words of an agentdesign server. */
const refusalOf = (message: string) =>
  JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });

describe("a bridge to a server behind a proxy (#20)", () => {
  test.each([
    [401, "Its token is missing, wrong or ended"],
    [404, "A server has one for every project, at its `/mcp`"],
  ])("refused at the opening with %d, says so and not to start the app", async (status, why) => {
    const { url, state } = gateway(status);
    state.said = refusalOf("No.");
    const agent = await bridged(url, "stdio-agent", "modern");
    const told = agent.client.getInstructions() ?? "";
    expect(told).toContain(`HTTP ${status}`);
    expect(told).toContain(why);
    expect(told).not.toContain("start the agentdesign app");
    const refused = toolError(await agent.call("create_page", { name: "P" }));
    expect(refused).toMatchObject({ kind: "host", reason: "request-refused" });
    expect(refused.message).toContain(why);
    expect(refused.message).toContain("Do not send it again");
  });

  test.each([
    [302, ""],
    [401, "<h1>Sign in</h1>"],
    [403, "<h1>Just a moment...</h1>"],
  ])(
    "another sign-in page put in front meanwhile (%d) gets one request, and no token after it",
    async (status, page) => {
      const folder = await mkdtemp(join(tmpdir(), "opendesign-bridge-"));
      cleanup.push(() => rm(folder, { recursive: true }));
      const file = join(folder, "headers");
      await writeFile(file, "Authorization: Bearer secret-token\n");
      const { url, state } = gateway(null);
      state.app = (await serve({ documents: singleDocument(memoryFixture().host) })).url;
      const agent = await bridged(url, "stdio-agent", "modern", [], ["--headers", file]);
      await agent.call("create_page", { name: "Before" });
      Object.assign(state, { status, said: page, seen: [] });
      for (const name of ["One", "Two", "Three"]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other, as an agent calls
        const refused = toolError(await agent.call("create_page", { name }));
        expect(refused.reason).toBe("request-refused");
        expect(refused.message).toContain(IN_FRONT);
        expect(refused.message).not.toContain("Its token");
      }
      expect(state.seen.filter((headers) => headers.has("authorization"))).toHaveLength(1);
      // Removed, the next call goes through.
      state.status = null;
      output(await agent.call("create_page", { name: "After" }));
    },
  );

  test("the server behind it not up yet, is told of the tools once it is, and finds how to work", async () => {
    const { url, state } = gateway(502);
    const agent = await bridged(url, "stdio-agent", "modern");
    expect(agent.client.getInstructions()).toBe(notRunningInstructions(new URL(url)));
    expect((await agent.client.listTools()).tools).toEqual([]);
    expect(toolError(await agent.call("create_page", { name: "P" })).reason).toBe(
      "app-not-running",
    );
    state.app = (await serve({ documents: singleDocument(memoryFixture().host) })).url;
    state.status = null;
    await waitFor(() => agent.listChanged() === 1);
    expect((await agent.client.listTools()).tools.length).toBeGreaterThan(0);
    // The instructions are those of the start: the guide has the ones the agent missed.
    expect(agent.client.getInstructions()).toBe(notRunningInstructions(new URL(url)));
    const { guide } = output<{ guide: string }>(await agent.call("get_guide", { topic: "access" }));
    expect(guide).toContain(SERVER_INSTRUCTIONS);
  });

  test.each([500, 502, 503, 504, 524])(
    "a write whose answer it replaced with %d is unknown, and not sent again",
    async (cut) => {
      const { host, session } = memoryFixture();
      const { url, state } = gateway(null);
      state.app = (await serve({ documents: singleDocument(host) })).url;
      const agent = await bridged(url, "stdio-agent", "modern");
      state.cut = cut;
      const lost = toolError(await agent.call("create_page", { name: "Once" }));
      expect(lost).toMatchObject({ kind: "host", reason: "outcome-unknown" });
      expect(lost.message).toContain("may or may not have been done");
      await Bun.sleep(APP_RETRY_MS);
      expect(state.calls).toBe(1);
      expect(Object.values(session.document.pages).map((page) => page.name)).toEqual(["Once"]);
    },
  );
});

test("a call to an app that is gone, its connection too, was not made: not unknown", async () => {
  const { url, state, stop } = gateway(null, { keeps: false });
  state.app = (await serve({ documents: singleDocument(memoryFixture().host) })).url;
  const agent = await bridged(url, "stdio-agent", "modern");
  output(await agent.call("create_page", { name: "P" }));
  await stop();
  const down = toolError(await agent.call("create_page", { name: "Q" }));
  expect(down).toMatchObject({ kind: "host", reason: "app-not-running" });
});

test("a call the server itself says it did not make, as it stops, is refused and not unknown", async () => {
  const { url, state } = gateway(null);
  state.app = (await serve({ documents: singleDocument(memoryFixture().host) })).url;
  const agent = await bridged(url, "stdio-agent", "modern");
  state.status = 503;
  state.said = JSON.stringify({
    jsonrpc: "2.0",
    error: { code: -32000, message: "The server is stopping.", data: { reason: NOT_RUN } },
    id: null,
  });
  const refused = toolError(await agent.call("create_page", { name: "P" }));
  expect(refused).toMatchObject({ kind: "host", reason: "request-refused" });
});

const withSecrets = (url: string) => `${url.replace("://", "://ann:s3cret@")}?key=t0ken#fr4gment`;

test("what the agent is told of the address has none of its secrets", async () => {
  const secrets = /ann|s3cret|t0ken|fr4gment/;
  const down = await bridged(
    withSecrets(`http://127.0.0.1:${await freePort()}/mcp`),
    "stdio-agent",
    "modern",
  );
  const refusing = await bridged(withSecrets(gateway(404).url), "stdio-agent", "modern");
  for (const { client, call } of [down, refusing]) {
    expect(client.getInstructions()).toContain("/mcp");
    expect(client.getInstructions()).not.toMatch(secrets);
    // oxlint-disable-next-line no-await-in-loop -- one session after the other
    const error = toolError(await call("create_page", { name: "P" }));
    expect(error.message).toContain("/mcp");
    expect(error.message).not.toMatch(secrets);
  }
});

test("a bridge to another machine says whose server to start, not an app of this one", () => {
  const told = notRunningInstructions(new URL("https://design.example.com/mcp"));
  expect(told).toContain("https://design.example.com started, by its owner");
  expect(told).not.toContain("start the agentdesign app");
  for (const words of ["List the tools again", "get_guide", "`access`", "restart this session"]) {
    expect(told).toContain(words);
  }
});

/** A `data:` URL of `bytes` bytes, more or less: what an agent sends for an inline image. */
function dataUrl(bytes: number): string {
  return `data:image/png;base64,${"A".repeat(Math.ceil((bytes * 4) / 3))}`;
}

describe("a request the app refuses", () => {
  test("is answered as refused, not as the app being down, and spares the calls in flight", async () => {
    const { host: inner } = memoryFixture();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    // `create_page` waits until the refused request has been answered.
    const host: DocumentHost = {
      ...inner,
      execute: async (name, input, author, options) => {
        await held;
        return inner.execute(name, input, author, options);
      },
    };
    const app = await serve({
      documents: singleDocument(host),
      assets: createMemoryAssetStore().store,
    });
    const agent = await bridged(app.url, "stdio-agent", "modern");

    const page = agent.call("create_page", { name: "P" });
    await Bun.sleep(100);
    const refused = toolError(await agent.call("add_image", { source: dataUrl(5 * 1024 * 1024) }));
    release();
    expect(refused).toMatchObject({ kind: "host", reason: "request-refused" });
    expect(refused.message).toContain("413");
    expect(output(await page)).toEqual({ pageId: "1-m" });
  });

  test("too large for the app is refused by it, and the bridge keeps serving", async () => {
    const { host } = memoryFixture();
    const app = await serve({
      documents: singleDocument(host),
      assets: createMemoryAssetStore().store,
    });
    const agent = await bridged(app.url, "stdio-agent", "legacy");
    const refused = toolError(await agent.call("add_image", { source: dataUrl(12 * 1024 * 1024) }));
    expect(refused).toMatchObject({ kind: "host", reason: "request-refused" });
    output(await agent.call("create_page", { name: "P" }));
  });
});
