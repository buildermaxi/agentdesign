// What the routes of a host tell someone whose access may end, or who is on another machine (#270).

import { HOST_PATH, hostActionPath } from "@opendesign/core";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHostRoutes, type HostRoutesOptions } from "../src/host-http.ts";

let server: Server | null = null;
afterEach(() => void server?.close());

async function serve(may: () => boolean, more: Partial<HostRoutesOptions>): Promise<string> {
  const routes = createHostRoutes({
    identity: { name: "agentdesign" } as never,
    actions: {},
    ...more,
  });
  const made = createServer(
    (req, res) => void routes.answer(req, res, req.url ?? "", { id: "ann", may }),
  );
  server = made;
  await new Promise<void>((resolve) => made.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(made.address() as AddressInfo).port}`;
}

test("who the server is, is not told to one whose access ended while they waited", async () => {
  let allowed = true;
  const url = await serve(() => allowed, {});
  expect((await fetch(url + HOST_PATH)).status).toBe(200);
  allowed = false;
  expect((await fetch(url + HOST_PATH)).status).toBe(403);
});

test("an action that fails says what its host lets it say", async () => {
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const actions = {
      new: async () => {
        throw new Error("EIO: /srv/designs/shop");
      },
    };
    const url = await serve(() => true, { actions, say: (text) => text.replace(/\/\S+/, "it") });
    const answer = await fetch(url + hostActionPath("new"), { method: "POST", body: "{}" });
    expect([answer.status, await answer.text()]).toEqual([500, "EIO: it"]);
  } finally {
    log.mockRestore();
  }
});
