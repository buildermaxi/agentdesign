import { request } from "node:http";
import { connect } from "node:net";
import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_PORT,
  MCP_PATH,
  singleDocument,
  startMcpServer,
  type StartMcpServerOptions,
} from "../src/index.ts";
import { canonical, connectClient, memoryFixture, recordingHost } from "./helpers.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((close) => close()));
});

async function serve(options: Partial<StartMcpServerOptions> = {}) {
  const { session, host: inner } = memoryFixture();
  const { host, authors } = recordingHost(inner);
  const started = await startMcpServer({
    services: { documents: singleDocument(host) },
    port: 0,
    ...options,
  });
  if (!started.ok) throw new Error(started.message);
  cleanup.push(() => started.close());
  return { session, authors, server: started, port: Number(new URL(started.url).port) };
}

/** A tool call that would create a page, sent raw with the given headers and path. */
function rawCall(
  port: number,
  headers: Record<string, string>,
  path = MCP_PATH,
  method = "POST",
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: "create_page", arguments: { name: "Injected" } },
  });
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (text += chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, body: text, headers: { ...res.headers } }),
        );
      },
    );
    req.on("error", reject);
    req.end(method === "POST" ? body : undefined);
  });
}

test("what is mounted beside the MCP gets its own paths, behind the same checks", async () => {
  const asked: string[] = [];
  let closed = false;
  const { port } = await serve({
    mount: {
      serves: (path) => path === "/beside" || path.startsWith("/beside/"),
      request(req, res) {
        asked.push(req.url ?? "");
        res.end("Beside.");
      },
      upgrade: (_req, socket) => void socket.destroy(),
      close: async () => void (closed = true),
    },
  });
  const host = `127.0.0.1:${port}`;
  const get = async (path: string, headers = {}) =>
    (await rawCall(port, { host, ...headers }, path, "GET")).status;
  expect(await get("/beside")).toBe(200);
  expect(await get("/beside/more?x=1")).toBe(200);
  expect(await get("/besides")).toBe(404);
  expect(await get("/beside", { host: "evil.example" })).toBe(403);
  expect(await get("/beside", { origin: "https://evil.example" })).toBe(403);
  expect((await rawCall(port, { host })).status).toBe(200);
  // Its own page may ask it for more, never the MCP; nor may a page of the other loopback name.
  expect(await get("/beside/own", { origin: `http://${host}` })).toBe(200);
  expect(await get("/beside", { origin: `http://localhost:${port}` })).toBe(403);
  expect((await rawCall(port, { host, origin: `http://${host}` })).status).toBe(403);
  expect(asked).toEqual(["/beside", "/beside/more?x=1", "/beside/own"]);
  await Promise.all(cleanup.splice(0).map((close) => close()));
  expect(closed).toBe(true);
});

describe("access", () => {
  test("listens on 127.0.0.1, path /mcp, with a fixed default port", async () => {
    const { server, port } = await serve();
    expect(server.url).toBe(`http://127.0.0.1:${port}/mcp`);
    expect(DEFAULT_PORT).toBe(7431);
  });

  test("accepts `Host` 127.0.0.1:<port> and localhost:<port>", async () => {
    const { port, authors } = await serve();
    const hosts = [`127.0.0.1:${port}`, `localhost:${port}`, `LOCALHOST:${port}`];
    const statuses = await Promise.all(
      hosts.map(async (host) => (await rawCall(port, { host })).status),
    );
    expect(statuses).toEqual([200, 200, 200]);
    expect(authors).toHaveLength(3);
  });

  test.each([
    ["another host name", (port: number) => ({ host: `evil.example:${port}` })],
    ["another port", (port: number) => ({ host: `127.0.0.1:${port + 1}` })],
    ["no port", () => ({ host: "localhost" })],
    ["[::1]", (port: number) => ({ host: `[::1]:${port}` })],
    ["an `Origin`", () => ({ origin: "https://evil.example" })],
    ["a localhost `Origin`", (port: number) => ({ origin: `http://localhost:${port}` })],
    ["`Origin: null`", () => ({ origin: "null" })],
    ["an empty `Origin`", () => ({ origin: "" })],
  ])("refuses %s with 403 before any tool runs", async (_, headers) => {
    const { port, authors, session } = await serve();
    const before = canonical(session);
    const { status } = await rawCall(port, headers(port));
    expect(status).toBe(403);
    expect(authors).toEqual([]);
    expect(canonical(session)).toBe(before);
  });

  test.each([
    ["X-Forwarded-For", { "x-forwarded-for": "127.0.0.1" }],
    ["X-Forwarded-Host", { "x-forwarded-host": "design.example.com" }],
    ["Forwarded", { forwarded: "for=127.0.0.1" }],
    ["X-Real-IP", { "x-real-ip": "127.0.0.1" }],
    ["CF-Connecting-IP", { "cf-connecting-ip": "203.0.113.9" }],
    ["Tailscale-User-Login", { "tailscale-user-login": "owner@example.com" }],
  ])("refuses what a proxy forwarded (%s), though its `Host` is of here", async (_, headers) => {
    const { port, authors } = await serve();
    const { status, body } = await rawCall(port, { host: `127.0.0.1:${port}`, ...headers });
    expect(status).toBe(403);
    expect(body).toContain("--remote");
    expect(authors).toEqual([]);
  });

  test("accepts an `Origin` in the allowlist, and only that one", async () => {
    const allowed = "http://localhost:6274";
    const { port, authors } = await serve({ allowedOrigins: [allowed] });
    expect((await rawCall(port, { origin: allowed })).status).toBe(200);
    expect((await rawCall(port, { origin: "http://localhost:6275" })).status).toBe(403);
    expect((await rawCall(port, { origin: "null" })).status).toBe(403);
    expect(authors).toHaveLength(1);
  });

  test("answers a browser's preflight from an allowed origin, and lets it read the response", async () => {
    const allowed = "http://localhost:6274";
    const { port, authors } = await serve({ allowedOrigins: [allowed] });
    const preflight = await rawCall(
      port,
      {
        origin: allowed,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type, mcp-protocol-version",
      },
      MCP_PATH,
      "OPTIONS",
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers).toMatchObject({
      "access-control-allow-origin": allowed,
      "access-control-allow-headers": "content-type, mcp-protocol-version",
      vary: "Origin",
    });
    expect(String(preflight.headers["access-control-allow-methods"])).toContain("POST");
    expect(authors).toEqual([]);

    const call = await rawCall(port, { origin: allowed });
    expect(call.status).toBe(200);
    expect(call.headers).toMatchObject({ "access-control-allow-origin": allowed, vary: "Origin" });
    expect(String(call.headers["access-control-expose-headers"])).toContain("mcp-session-id");

    // A request without `Origin` (not a browser) gets no CORS header.
    expect((await rawCall(port, {})).headers["access-control-allow-origin"]).toBeUndefined();
    const refused = await rawCall(port, { origin: "http://localhost:1" }, MCP_PATH, "OPTIONS");
    expect(refused.status).toBe(403);
    expect(refused.headers["access-control-allow-origin"]).toBeUndefined();
  });

  test("answers 404 on another path, before any tool runs", async () => {
    const { port, authors } = await serve();
    const paths = ["/", "/mcp/", "/mcpx", "/other", "http://[/mcp"];
    const statuses = await Promise.all(
      paths.map(async (path) => (await rawCall(port, {}, path)).status),
    );
    expect(statuses).toEqual([404, 404, 404, 404, 404]);
    expect((await rawCall(port, {}, "/mcp?x=1")).status).toBe(200);
    expect(authors).toHaveLength(1);
  });

  test("a taken port gives the documented error, without trying another", async () => {
    const { port } = await serve();
    const { host } = memoryFixture();
    const second = await startMcpServer({ services: { documents: singleDocument(host) }, port });
    expect(second).toMatchObject({ ok: false, reason: "port-in-use" });
    if (!second.ok) expect(second.message).toContain(`Port ${port}`);
  });

  test("close() frees the port", async () => {
    const { host } = memoryFixture();
    const first = await startMcpServer({ services: { documents: singleDocument(host) }, port: 0 });
    if (!first.ok) throw new Error(first.message);
    const port = Number(new URL(first.url).port);
    // An open client connection must not keep the port.
    const connected = await connectClient(first.url, "agent");
    await connected.listTools();
    await first.close();
    await connected.close();
    const again = await startMcpServer({ services: { documents: singleDocument(host) }, port });
    expect(again.ok).toBe(true);
    if (again.ok) await again.close();
  });

  test("answers on a connection idle for longer than Node keeps one, and close() ends it", async () => {
    const { server, port, authors } = await serve();
    const socket = connect(port, "127.0.0.1");
    const closed = new Promise<"closed">((resolve) => socket.on("close", () => resolve("closed")));
    socket.on("error", () => {});
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "create_page", arguments: { name: "Later" } },
    });
    // A reply may come in several chunks: only its first one has the status.
    let answered: ((status: string) => void) | undefined;
    socket.on("data", (chunk: Buffer) => {
      const [line = ""] = chunk.toString().split("\r\n", 1);
      if (line.startsWith("HTTP/")) answered?.(line);
    });
    const ask = (): Promise<string> => {
      const answer = new Promise<string>((resolve) => (answered = resolve));
      socket.write(
        `POST ${MCP_PATH} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n` +
          `Accept: application/json, text/event-stream\r\nContent-Length: ${body.length}\r\n\r\n${body}`,
      );
      return Promise.race([answer, closed]);
    };
    expect(await ask()).toBe("HTTP/1.1 200 OK");
    // Node's own limit is 5 s, looked at once a second.
    expect(await Promise.race([closed, Bun.sleep(7000)])).toBeUndefined();
    expect(await ask()).toBe("HTTP/1.1 200 OK");
    expect(authors).toHaveLength(2);
    await server.close();
    expect(await closed).toBe("closed");
  }, 60_000);

  test("serves several clients at once on the same document", async () => {
    const { server, session } = await serve();
    const clients = await Promise.all(
      ["a", "b", "c"].map((name) => connectClient(server.url, name)),
    );
    for (const c of clients) cleanup.push(() => c.close());
    await Promise.all(
      clients.map((c, i) => c.callTool({ name: "create_page", arguments: { name: `Page ${i}` } })),
    );
    expect(
      Object.values(session.document.pages)
        .map((page) => page.name)
        .toSorted(),
    ).toEqual(["Page 0", "Page 1", "Page 2"]);
  });
});
