// The network a page gives the client (#265), against a server on a real port. What the client does
// is tested in `core`, and with the real host in `packages/server`.

import {
  createDocument,
  serializeDocument,
  SYNC_PROTOCOLS,
  type SyncClient,
} from "@opendesign/core";
import { expect, test } from "bun:test";
import { connectDocument } from "../src/sync.ts";

test("a page follows a document over its own WebSocket and fetch, and leaves", async () => {
  const text = serializeDocument(createDocument());
  const heard: unknown[] = [];
  const left = Promise.withResolvers<void>();
  const scope = { environment: "e", document: "d", generation: 1 };
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request, own) {
      const { pathname, search } = new URL(request.url);
      if (pathname === "/sync/socket") return own.upgrade(request) ? undefined : new Response("");
      heard.push(pathname + search);
      return Response.json({ ...scope, revision: 3, text });
    },
    websocket: {
      message(socket, message) {
        const { type } = JSON.parse(String(message)) as { type: string };
        heard.push(type);
        if (type !== "hello") return;
        const protocol = SYNC_PROTOCOLS[0];
        const rest = { protocol, features: [], view: "v", path: "/a", revision: 3 };
        socket.send(JSON.stringify({ type: "welcome", ...scope, ...rest, resumed: false }));
      },
      close: () => left.resolve(),
    },
  });
  let client: SyncClient | undefined;
  try {
    const shown = await new Promise((resolve) => {
      client = connectDocument(`http://127.0.0.1:${server.port}`, {
        document: { path: "/a" },
        onReset: resolve,
      });
    });
    expect(shown).toEqual(createDocument());
    expect(client?.revision).toBe(3);
    expect(heard).toEqual(["hello", "/sync/documents/d/1/snapshot?view=v"]);
    client?.close();
    await left.promise;
  } finally {
    client?.close();
    await server.stop(true);
  }
});
