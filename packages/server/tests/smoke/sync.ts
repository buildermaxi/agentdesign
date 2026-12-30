// The views of the built server (#265): `dist/serve.mjs` on Node, with its real `ws`, which the other
// tests cannot have: Bun puts its own in place of it. `bun run smoke:serve`.

import {
  createSyncClient,
  serializeDocument,
  SYNC_SOCKET_PATH,
  type SyncClient,
} from "@opendesign/core";
import { connectAgent } from "@opendesign/mcp/testing";
import { beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildServe, DIST } from "../../../../scripts/build.ts";
import { socketTransport, until } from "../sync-sockets.ts";

let base: string;

beforeAll(async () => {
  expect(await buildServe()).toBe(true);
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-sync-")));
  await fs.mkdir(join(base, "designs"));
});

async function start(port = "0") {
  const args = [join(DIST, "serve.mjs"), join(base, "designs"), "--port", port];
  const child = Bun.spawn(
    ["node", ...args, "--assets", join(base, "assets"), "--fonts", join(base, "fonts")],
    { stdout: "pipe", stderr: "inherit" },
  );
  let line = "";
  for await (const chunk of child.stdout) {
    line += new TextDecoder().decode(chunk);
    if (line.includes("\n")) break;
  }
  const url = new URL(/(http:\S+)\n$/.exec(line)?.[1] ?? "");
  return { url, child };
}

/** What the server answers to `request`, as text. */
function raw(port: number, request: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(port, "127.0.0.1", () =>
      socket.write(`${request.join("\r\n")}\r\n\r\n`),
    );
    let text = "";
    socket.on("data", (data) => {
      text += data.toString();
      if (text.includes("\r\n\r\n")) socket.end();
    });
    socket.on("close", () => resolve(text));
    socket.on("error", reject);
  });
}

test("a view follows an agent, writes, and lives through a crash of the server", async () => {
  let server = await start();
  const { port, origin } = server.url;
  let agent = await connectAgent(server.url.href, "smoke");
  const file = join(base, "designs/card.opendesign");
  const { pageId } = (await agent.call("create_file", { path: file })).structuredContent as {
    pageId: string;
  };
  const statuses: string[] = [];
  const client: SyncClient = createSyncClient({
    transport: socketTransport(origin),
    timers: {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
    document: { path: file },
    features: ["write", "presence"],
    onStatus: (status) =>
      statuses.push(status.state === "connecting" && status.linked ? "linked" : status.state),
  });
  const name = () => client.document?.pages[pageId]?.name;
  const same = async () =>
    client.document !== null &&
    serializeDocument(client.document) === (await fs.readFile(file, "utf8"));
  await until(() => client.status.state === "live");
  await agent.call("rename_page", { pageId, name: "Agent" });
  await until(() => name() === "Agent");
  expect(await client.execute("renamePage", { pageId, name: "Person" })).toMatchObject({
    ok: true,
  });
  expect(await same()).toBe(true);

  await agent.close();
  server.child.kill("SIGKILL");
  await server.child.exited;
  await until(() => client.status.state === "connecting");
  server = await start(port);
  agent = await connectAgent(server.url.href, "smoke");
  await until(() => client.status.state === "live");
  expect(name()).toBe("Person");
  expect(await client.execute("renamePage", { pageId, name: "Again" })).toMatchObject({ ok: true });
  expect(await same()).toBe(true);
  // `linked`: the server is there, and its text on the way.
  expect(statuses).toEqual(["linked", "live", "connecting", "linked", "live"]);

  // A view that stays holds the server no longer than its writes.
  await agent.close();
  server.child.kill("SIGTERM");
  expect(await server.child.exited).toBe(0);
  client.close();
}, 60_000);

test("only a WebSocket of this machine is opened; another protocol offered changes nothing", async () => {
  const { url, child } = await start();
  const port = Number(url.port);
  const upgrade = (path: string, host: string, protocol: string, ...more: string[]) =>
    raw(port, [
      `GET ${path} HTTP/1.1`,
      `Host: ${host}`,
      "Connection: Upgrade",
      `Upgrade: ${protocol}`,
      "Sec-WebSocket-Version: 13",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      ...more,
    ]);
  const here = `127.0.0.1:${port}`;
  expect(await upgrade(SYNC_SOCKET_PATH, here, "websocket")).toStartWith("HTTP/1.1 101");
  expect(await upgrade(SYNC_SOCKET_PATH, "evil.example", "websocket")).toStartWith("HTTP/1.1 403");
  const origin = "Origin: https://evil.example";
  expect(await upgrade(SYNC_SOCKET_PATH, here, "websocket", origin)).toStartWith("HTTP/1.1 403");
  expect(await upgrade("/sync/other", here, "websocket")).toStartWith("HTTP/1.1 404");
  // Java's client offers `h2c` on every request: the MCP answers it as any other.
  const mcp = await upgrade("/mcp", here, "h2c", "Accept: text/event-stream");
  expect(mcp).toStartWith("HTTP/1.1 ");
  expect(mcp).toBe(
    (await raw(port, [`GET /mcp HTTP/1.1`, `Host: ${here}`, "Accept: text/event-stream"])).replace(
      /Date: .*/,
      /Date: .*/.exec(mcp)?.[0] ?? "",
    ),
  );
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
}, 60_000);
