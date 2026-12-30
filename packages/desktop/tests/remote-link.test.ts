// The link of a window to a project of a server elsewhere (#270), on a server of the test's. The
// real ones, in real Electron, are in `smoke/remote.ts`.

import {
  type CodeAnswer,
  HOST_EVENTS_PATH,
  HOST_PATH,
  type HostList,
  type PlaceAway,
  SCHEMA_VERSION,
  SESSION_PATH,
  SYNC_PROTOCOLS,
} from "@opendesign/core";
import { createRemoteClient, readRemoteAddress } from "@opendesign/server";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRemoteLink, type RemoteLinkOptions } from "../src/remote-link.ts";
import { createSecretStore } from "../src/token-store.ts";

const BASE = "/projects/5a0b";
const CODE = "4HN80VC5RJ2D";
const refusal = (message: string) => JSON.stringify({ jsonrpc: "2.0", error: { message } });

/** What the server elsewhere, and what is in front of it, answer now. */
let state: {
  tokens: Record<string, { id: string; name: string }>;
  granted: boolean;
  /** Another sign-in page is in front of it. */
  guarded: boolean;
  schema: number;
  /** What a proxy answers in place of a server that is down. */
  down: number | "silent" | null;
  /** It does not say whose the token is. */
  unsure: boolean;
};
let server: Server;
let port: number;
let asked: IncomingMessage[];
/** The headers another sign-in page had. */
let guardSaw: string[];
/** Connections that carry nothing any more, as those of a machine that slept: none says so. */
let dead: Set<Socket>;
let streams: ServerResponse[];
let links: ReturnType<typeof createRemoteLink>[];
/** The server goes down as soon as it refused a token. */
let downOnceRefused: boolean;

function answer(req: IncomingMessage, res: ServerResponse): void {
  asked.push(req);
  if (dead.has(req.socket)) return;
  if (state.down === "silent") return;
  if (state.down !== null) return void res.writeHead(state.down).end("<h1>Bad gateway</h1>");
  const give = (status: number, body: string) =>
    res.writeHead(status, { "content-type": "application/json" }).end(body);
  if (state.guarded) {
    guardSaw.push(JSON.stringify(req.headers));
    return void res.writeHead(302, { location: "https://sign-in.example/login" }).end();
  }
  const token = /^Bearer (.*)$/.exec(req.headers.authorization ?? "")?.[1];
  const person = state.tokens[token ?? ""];
  if (person === undefined) {
    give(401, refusal("Not signed in."));
    if (token !== undefined && downOnceRefused) state.down = 503;
    return;
  }
  const projects = state.granted ? [{ id: "5a0b", name: "Shop", writes: true }] : [];
  if (req.url === SESSION_PATH) {
    if (state.unsure) return void give(500, "{}");
    const expiresAt = "2027-01-27T12:00:00.000Z";
    return void give(200, JSON.stringify({ ...person, expiresAt, projects }));
  }
  if (!state.granted) return void give(404, refusal("No such project."));
  if (req.url === BASE + HOST_EVENTS_PATH) {
    res.writeHead(200, { "content-type": "text/event-stream" }).write(":\n\n");
    streams.push(res);
    return;
  }
  if (req.url === `${BASE}/images`) {
    req.resume();
    return void give(201, JSON.stringify({ src: "asset://ab", width: 2, height: 3 }));
  }
  if (req.url !== BASE + HOST_PATH) return void give(404, refusal("Nothing is here."));
  give(
    200,
    JSON.stringify({
      name: "agentdesign",
      version: "0.1.0",
      protocols: SYNC_PROTOCOLS,
      schema: state.schema,
      environment: "theirs",
      kind: "project",
      folder: "Shop",
    }),
  );
}

async function listen(at = 0): Promise<void> {
  server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(at, "127.0.0.1", resolve));
  ({ port } = server.address() as AddressInfo);
}
const stop = () =>
  new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });

beforeEach(async () => {
  state = {
    tokens: { od_ann: { id: "a1", name: "Ann" }, od_eve: { id: "e1", name: "Eve" } },
    granted: true,
    guarded: false,
    schema: SCHEMA_VERSION,
    down: null,
    unsure: false,
  };
  dead = new Set();
  downOnceRefused = false;
  [asked, guardSaw, streams, links] = [[], [], [], []];
  await listen();
});
afterEach(async () => {
  await Promise.all(links.map((one) => one.quit([])));
  await stop();
});

async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- one look after the other
  while (!holds()) await new Promise((resolve) => setTimeout(resolve, 2));
}

function link(kept: string | null = null, options: Partial<RemoteLinkOptions> = {}) {
  const told = {
    kept,
    asks: [] as Parameters<RemoteLinkOptions["ask"]>[0][],
    accounts: [] as { name: string; project: string; writes: boolean }[],
    reached: [] as boolean[],
    away: [] as (PlaceAway | null)[],
    changed: [] as HostList[],
  };
  const made = createRemoteLink({
    address: readRemoteAddress(`http://127.0.0.1:${port}${BASE}/`),
    tokens: {
      read: () => told.kept,
      keep: (token) => void (told.kept = token),
      forget: () => ((told.kept = null), true),
    },
    enter: async () => ({ is: "refused", of: "code", message: "No code is taken here." }),
    ask: (one) => void told.asks.push(one),
    onAccount: ({ account, project, writes }) =>
      void told.accounts.push({ name: account.name, project, writes }),
    onReached: (_reached, again) => void told.reached.push(again),
    onAway: (away) => void told.away.push(away),
    onChanged: (list) => void told.changed.push(list),
    retryMs: 5,
    ...options,
  });
  links.push(made);
  return Object.assign(made, { told });
}

test("a person signs in once: their token is kept, and sent with each request", async () => {
  const one = link();
  await one.start();
  expect(one.told.asks).toEqual([{ message: null, busy: false }]);
  expect(asked).toEqual([]);
  await one.signIn("od_wrong");
  expect(one.told.asks.at(-1)?.message).toContain("not valid");
  expect(one.told.kept).toBeNull();
  await one.signIn("od_ann");
  expect(one.told.asks.at(-1)).toBeNull();
  expect(one.told.kept).toBe("od_ann");
  expect(one.told.accounts).toEqual([{ name: "Ann", project: "Shop", writes: true }]);
  expect(one.now?.agents).toEqual({ on: true, url: `http://127.0.0.1:${port}/mcp` });
  expect([one.joined, one.remote, one.now?.owned]).toEqual([true, true, false]);

  const next = link("od_ann");
  await next.start();
  expect(next.told.asks).toEqual([]);
  expect(next.told.reached).toEqual([false]);
  await until(() => streams.length === 2);
  streams[1]!.write("data: files\n\n");
  await until(() => next.told.changed.length > 0);
  expect(next.told.changed).toEqual(["files"]);
});

test("a code signs in with what it gave, and one refused leaves what was asked", async () => {
  const given: string[] = [];
  const one = link(null, {
    async enter(code) {
      given.push(code);
      if (code !== CODE) return { is: "refused", of: "code", message: "This code expired." };
      one.told.kept = "od_ann";
      return { is: "in" };
    },
  });
  await one.start();
  await one.signIn("4HN8-0VC5");
  expect(one.told.asks.at(-1)).toMatchObject({ busy: false });
  expect(one.told.asks.at(-1)?.message).toContain("code");
  await one.signIn("https://other.example.com/projects/5a0b#code=4HN8-0VC5-RJ2D");
  expect(one.told.asks.at(-1)?.message).toContain("another server");
  // Nothing left for a server it is not for.
  expect([given, asked]).toEqual([[], []]);
  await one.signIn("0000-0000-0000");
  expect(one.told.asks.at(-1)).toEqual({ message: "This code expired.", busy: false });
  expect(one.told.kept).toBeNull();
  await one.signIn(`http://127.0.0.1:${port}${BASE}#code=4HN8-0VC5-RJ2D`);
  await until(() => one.now !== null);
  expect(given).toEqual(["0".repeat(12), CODE]);
  expect(one.told.asks.at(-1)).toBeNull();
  expect(one.told.accounts.at(-1)).toMatchObject({ name: "Ann", project: "Shop" });
  expect(JSON.stringify(one.told)).not.toContain(CODE);
});

test("a look still on its way when a code is sent says nothing while it is used", async () => {
  state.granted = false;
  const used = Promise.withResolvers<CodeAnswer>();
  const one = link("od_ann", { enter: () => used.promise });
  await one.start();
  const before = asked.length;
  await until(() => asked.length > before);
  const entering = one.signIn(CODE);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(one.told.asks.at(-1)).toEqual({ message: null, busy: true, why: "removed" });
  used.resolve({ is: "refused", of: "code", message: "This code expired." });
  await entering;
  expect(one.told.asks.at(-1)).toEqual({
    message: "This code expired.",
    busy: false,
    why: "removed",
  });
  // It is looked at again, as before.
  state.granted = true;
  await until(() => one.now !== null);
});

test("a server that goes is waited for, and nothing asked meanwhile waits or goes elsewhere", async () => {
  const one = link("od_ann");
  await one.start();
  await until(() => streams.length === 1);
  const at = port;
  await stop();
  await until(() => one.told.away.length > 0);
  expect(one.told.away[0]?.message).toContain("does not answer");
  expect(one.now).toBeNull();
  expect(await one.reach()).toBeNull();
  await listen(at);
  await until(() => one.now !== null);
  // Something else may have answered meanwhile: only its return ends it.
  expect(one.told.away.at(0)?.step).toBe("network");
  expect(one.told.away.at(-1)).toBeNull();
  expect(one.told.reached).toEqual([false, true]);
  expect(one.told.kept).toBe("od_ann");
});

test("one that never answered is waited for from the start, and its address is the only one", async () => {
  const at = port;
  await stop();
  const one = link("od_ann");
  void one.start();
  await until(() => one.told.away.length > 0);
  const reached = one.reach();
  await listen(at);
  expect((await reached)?.client.address).toBe(`http://127.0.0.1:${at}${BASE}`);
  expect(one.told.away.at(-1)).toBeNull();
});

test("an access that ends asks to sign in again, and the window stays its person's", async () => {
  const one = link("od_ann");
  await one.start();
  await until(() => streams.length === 1);
  const { od_ann: ann } = state.tokens;
  delete state.tokens.od_ann;
  streams[0]!.destroy();
  await until(() => one.told.asks.length > 0);
  expect(one.told.asks[0]?.message).toContain("Your access ended");
  expect(one.told.kept).toBeNull();
  await one.signIn("od_eve");
  expect(one.told.asks.at(-1)?.message).toContain("another person's");
  expect(one.now).toBeNull();
  state.tokens.od_ann2 = ann!;
  await one.signIn("od_ann2");
  expect(one.told.reached).toEqual([false, true]);
  expect(one.told.kept).toBe("od_ann2");
});

test("the access of a window that ends leaves the new one given meanwhile, and goes on with it", async () => {
  const one = link("od_ann");
  await one.start();
  await until(() => streams.length === 1);
  // From Settings: the window is there, and keeps the one it has.
  const { od_ann: ann } = state.tokens;
  state.tokens.od_ann2 = ann!;
  one.told.kept = "od_ann2";
  one.tryNow();
  delete state.tokens.od_ann;
  streams[0]!.destroy();
  await until(() => one.told.reached.length === 2 || one.told.asks.length > 0);
  expect([one.told.reached, one.told.asks, one.told.kept]).toEqual([[false, true], [], "od_ann2"]);
});

test("an access that ends once Settings signed in as someone else asks, and is no outage", async () => {
  const one = link("od_ann");
  await one.start();
  await until(() => streams.length === 1);
  one.told.kept = "od_eve";
  delete state.tokens.od_ann;
  streams[0]!.destroy();
  await until(() => one.told.asks.length > 0 || one.told.away.length > 0);
  expect(one.told.away).toEqual([]);
  expect(one.told.asks.at(-1)?.message).toContain("another person's");
  expect(one.now).toBeNull();
  // The one who was signed in there since keeps their access.
  expect(one.told.kept).toBe("od_eve");
});

test("an access that ended is asked for again, though the server goes before it takes another", async () => {
  const one = link("od_ann");
  await one.start();
  await until(() => streams.length === 1);
  one.told.kept = "od_eve";
  const { od_ann: ann } = state.tokens;
  delete state.tokens.od_ann;
  // It refuses the access, and is down for all that is asked next.
  downOnceRefused = true;
  streams[0]!.destroy();
  await until(() => one.told.asks.length > 0 || one.told.away.length > 0);
  expect(one.told.away).toEqual([]);
  expect(one.told.asks.at(-1)).toMatchObject({ busy: false, why: "ended" });
  downOnceRefused = false;
  state.down = null;
  state.tokens.od_ann2 = ann!;
  one.told.kept = "od_ann2";
  one.tryNow();
  await until(() => one.now !== null);
  expect(one.told.asks.at(-1)).toBeNull();
});

test("another person signed in from Settings during an outage does not have the designs open", async () => {
  const one = link("od_ann");
  await one.start();
  await until(() => streams.length === 1);
  state.down = 503;
  streams[0]!.destroy();
  await until(() => one.told.away.length > 0);
  one.told.kept = "od_eve";
  state.down = null;
  one.tryNow();
  await until(() => one.told.asks.length > 0);
  expect(one.told.asks.at(-1)?.message).toContain("another person's");
  expect(one.told.away.at(-1)).toBeNull();
});

test("a project taken back is looked for again, with the same token", async () => {
  state.granted = false;
  const one = link("od_ann");
  void one.start();
  await until(() => one.told.asks.length > 0);
  // The question says who can give it back.
  expect(one.told.asks[0]).toEqual({ message: null, busy: false, why: "removed" });
  expect(one.told.kept).toBe("od_ann");
  state.granted = true;
  await until(() => one.now !== null);
  expect(one.told.asks.at(-1)).toBeNull();
});

test("once it asks, only the person's own access ends the question, whatever the server does", async () => {
  state.granted = false;
  const one = link("od_ann");
  void one.start();
  await until(() => one.told.asks.length > 0);
  const last = () => one.told.asks.at(-1);
  // Away since: nobody was let in by that.
  state.down = 502;
  await until(() => last()?.message?.includes("asked again") === true);
  state.down = null;
  await until(() => last()?.message === null);
  expect(last()).toMatchObject({ why: "removed" });
  state.guarded = true;
  await until(() => last()?.message?.includes("Ask the server's owner to remove it") === true);
  expect(one.told.away).toEqual([]);
  expect(one.told.asks).not.toContain(null);
  state.guarded = false;
  state.granted = true;
  await until(() => one.now !== null);
  expect(last()).toBeNull();
});

test("a code of another person leaves the question where it is", async () => {
  const one = link("od_ann", {
    async enter() {
      one.told.kept = "od_eve";
      return { is: "in" };
    },
  });
  await one.start();
  delete state.tokens["od_ann"];
  for (const stream of streams) stream.end();
  await until(() => one.told.asks.length > 0);
  await one.signIn(CODE);
  await until(() => one.told.asks.at(-1)?.message?.includes("another person's") === true);
  expect(one.told.asks).not.toContain(null);
  expect(one.told.away).toEqual([]);
});

test("another sign-in page in front of the server is said, has no token, and is waited for", async () => {
  state.guarded = true;
  const one = link("od_ann");
  void one.start();
  await until(() => one.told.away.length > 0);
  expect(one.told.away[0]?.step).toBe("edge");
  expect(one.told.away[0]?.message).toContain("Ask the server's owner to remove it");
  const typing = link();
  await typing.start();
  await typing.signIn("od_ann");
  expect(typing.told.asks.at(-1)?.message).toContain("Ask the server's owner to remove it");
  expect(guardSaw.join()).not.toMatch(/od_ann|authorization/i);
  // The access is as it was once that page is gone.
  expect(one.told.kept).toBe("od_ann");
  state.guarded = false;
  await until(() => one.now !== null);
  expect(one.told.away.at(-1)).toBeNull();
});

test("one put in front while the window is on the server is told at its next look, with no token", async () => {
  const one = link("od_ann");
  await one.start();
  await until(() => streams.length === 1);
  state.guarded = true;
  streams[0]!.destroy();
  await until(() => one.told.away.length > 0);
  expect(one.told.away[0]?.step).toBe("edge");
  expect(guardSaw.join()).not.toContain("od_ann");
  expect(one.told.asks).toEqual([]);
});

test("a server the person asks for is tried at once, not at the next look", async () => {
  state.guarded = true;
  const one = link("od_ann", { retryMs: 60_000 });
  await one.start();
  expect(one.now).toBeNull();
  state.guarded = false;
  one.tryNow();
  await until(() => one.now !== null);
  expect(one.told.away.at(-1)).toBeNull();
});

/** A clock the test moves: what waits runs once its time came. */
function clock() {
  let time = Date.parse("2026-12-30T12:00:00.000Z");
  const waiting = new Map<object, { at: number; run: () => void }>();
  return {
    now: () => time,
    timers: {
      setTimeout(run: () => void, ms: number) {
        const key = {};
        waiting.set(key, { at: time + ms, run });
        return key;
      },
      clearTimeout: (key: unknown) => void waiting.delete(key as object),
    },
    advance(ms: number) {
      time += ms;
      for (const [key, { at, run }] of waiting) if (at <= time && waiting.delete(key)) run();
    },
  };
}

test("it says when it is asked next, later each time, and that it is being asked", async () => {
  const time = clock();
  state.down = 503;
  const told: (number | null)[] = [];
  const one = link("od_ann", {
    timers: time.timers,
    now: time.now,
    retryMs: 1000,
    onTry: () => void told.push(one.trying ? null : one.nextTry! - time.now()),
  });
  await one.start();
  expect([one.trying, one.nextTry]).toEqual([false, time.now() + 1000]);
  time.advance(1000);
  expect([one.trying, one.nextTry]).toEqual([true, null]);
  await until(() => !one.trying);
  expect(told).toEqual([null, 1000, null, 2000]);
  // The same absence, whatever the number of tries: it is told once.
  expect(one.told.away).toHaveLength(1);
  expect(one.told.away[0]).toMatchObject({ since: "2026-12-30T12:00:00.000Z", outage: true });
  one.tryNow();
  time.advance(0);
  state.down = null;
  await until(() => one.now !== null || !one.trying);
  if (one.now === null) time.advance(1000);
  await until(() => one.now !== null);
  expect([one.trying, one.nextTry]).toEqual([false, null]);
});

test("paused, the server is asked nothing until the person says so, not even as the machine wakes", async () => {
  const time = clock();
  state.down = 503;
  const one = link("od_ann", { timers: time.timers, now: time.now, retryMs: 1000 });
  await one.start();
  one.pause();
  expect(one.nextTry).toBeNull();
  const { length } = asked;
  time.advance(60_000);
  one.wake();
  time.advance(60_000);
  expect([asked.length, one.trying, one.nextTry]).toEqual([length, false, null]);
  state.down = null;
  one.tryNow();
  time.advance(0);
  await until(() => one.now !== null);
  expect(one.told.away.at(-1)).toBeNull();
});

test("a look on its way as it is paused says nothing", async () => {
  const time = clock();
  state.down = 503;
  const one = link("od_ann", { timers: time.timers, now: time.now, retryMs: 1000 });
  await one.start();
  state.down = null;
  time.advance(1000);
  expect(one.trying).toBe(true);
  one.pause();
  const { length } = asked;
  await until(() => asked.length > length || asked.length > 1);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect([one.now, one.trying, one.told.reached]).toEqual([null, false, []]);
});

test("as the machine wakes the server is looked at on new connections, not on those of before", async () => {
  const one = link("od_ann");
  await one.start();
  await until(() => streams.length === 1);
  // The network went without a word: what goes through what is open is lost.
  for (const { socket } of asked) dead.add(socket);
  one.wake();
  expect(one.now).toBeNull();
  await until(() => one.now !== null);
  expect(one.told.reached).toEqual([false, true]);
  // It was never said to be away, nor its person asked again.
  expect([one.told.away, one.told.asks]).toEqual([[], []]);
  await until(() => streams.length === 2);
  // The stream of before says nothing more, not even that it ends.
  streams[0]!.write("data: files\n\n");
  streams[0]!.destroy();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect([one.told.changed, one.told.reached.length]).toEqual([[], 2]);
});

test("a look from before the machine slept says nothing after, nor ends the ones since", async () => {
  state.down = "silent";
  const one = link("od_ann", { retryMs: 40 });
  void one.start();
  await until(() => asked.length === 2);
  state.down = 503;
  one.wake();
  await until(() => one.told.away.length === 1);
  for (const { socket } of asked.slice(0, 2)) socket.destroy();
  await until(() => asked.length > 5);
  expect(one.told.away.map((away) => away?.step)).toEqual(["server"]);
  state.down = null;
  await until(() => one.now !== null);
  expect(one.told.reached).toEqual([false]);
});

test("as the machine wakes while someone signs in, that goes on alone", async () => {
  state.down = "silent";
  const one = link();
  await one.start();
  const signing = one.signIn("od_ann");
  await until(() => asked.length === 2);
  state.down = null;
  one.wake();
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const { socket } of asked.slice(0, 2)) socket.destroy();
  await signing;
  // On a link of before, it is lost, and says so once.
  expect(one.now).toBeNull();
  expect(one.told.asks.at(-1)?.message).toContain("does not answer");
  expect(one.told.reached).toEqual([]);
  await one.signIn("od_ann");
  expect(one.told.kept).toBe("od_ann");
  expect(one.told.reached).toEqual([false]);
});

test("one that does not say who is signed in is there all the same", async () => {
  state.unsure = true;
  const one = link("od_ann");
  void one.start();
  await until(() => one.told.away.length === 1);
  expect(one.told.away[0]?.step).toBe("server");
  expect(one.told.away[0]?.message).toContain("does not say who is signed in. It is asked again.");
  state.unsure = false;
  await until(() => one.now !== null);
});

test("a server that nothing brings to is of the network, whatever it said before", async () => {
  state.down = 503;
  const one = link("od_ann");
  void one.start();
  await until(() => one.told.away.at(-1)?.step === "server");
  await stop();
  await until(() => one.told.away.at(-1)?.step === "network");
  await listen(port);
  state.down = null;
  await until(() => one.now !== null);
  expect(one.told.away.at(-1)).toBeNull();
});

test("once the credential is refused nothing more is asked, not even as the machine wakes", async () => {
  state.tokens = {};
  const one = link("od_ann");
  await one.start();
  expect(one.told.asks).toHaveLength(1);
  const count = asked.length;
  one.wake();
  one.tryNow();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect([asked.length, one.told.asks.length]).toEqual([count, 1]);
});

test("the first step that fails is the one said, with since when, and no secret", async () => {
  // All of them fail: each is said once the one before it is there.
  const { tokens } = state;
  state = {
    tokens: {},
    granted: false,
    guarded: true,
    schema: SCHEMA_VERSION + 1,
    down: 502,
    unsure: false,
  };
  const one = link("od_ann");
  const start = Date.now();
  void one.start();
  const step = (name: string) => until(() => one.told.away.at(-1)?.step === name);
  // What is in front of it answers: the network is there.
  await step("server");
  expect(one.told.away[0]?.message).toContain("does not answer: HTTP 502.");
  const since = Date.parse(one.told.away[0]!.since);
  expect(since).toBeGreaterThanOrEqual(start);
  state.down = null;
  await step("edge");
  // The same absence, whatever keeps it going.
  expect(Date.parse(one.told.away.at(-1)!.since)).toBe(since);
  state.guarded = false;
  await until(() => one.told.asks.length > 0);
  expect(one.told.away.at(-1)).toBeNull();
  expect(one.told.asks.at(-1)?.message).toContain("Your access ended");
  state.tokens = tokens;
  await one.signIn("od_ann");
  expect(one.told.asks.at(-1)?.message).toContain("can give it back");
  state.granted = true;
  await one.signIn("od_ann");
  expect(one.told.asks.at(-1)?.message).toContain("The server cannot be used");
  state.schema = SCHEMA_VERSION;
  await one.signIn("od_ann");
  expect(one.now).not.toBeNull();
  const said = JSON.stringify([one.told.away, one.told.asks]);
  for (const secret of ["od_ann", "Bad gateway"]) {
    expect(said).not.toContain(secret);
  }
});

test("one of another version, or no address of a project, is not used", async () => {
  state.schema = SCHEMA_VERSION + 1;
  const old = link("od_ann");
  void old.start();
  await until(() => old.told.away.length > 0);
  expect(old.told.away[0]?.message).toContain("this app is the older of the two: update it.");
  expect(old.now).toBeNull();

  const wrong = link("od_ann", { address: readRemoteAddress("https://design.example.com") });
  await wrong.start();
  expect(wrong.told.away[0]?.message).toContain("is not the address of a project");
  expect(await wrong.reach()).toBeNull();
});

test("an address is a project's, over https unless it is of this machine", () => {
  const base = "https://design.example.com/projects/5a0b";
  expect(readRemoteAddress(`${base}/#agentdesign%3A`)).toEqual({
    origin: "https://design.example.com",
    place: "design.example.com",
    project: "5a0b",
    base,
  });
  for (const wrong of [
    "http://design.example.com/projects/5a0b",
    "https://ann:x@design.example.com/projects/5a0b",
    "https://design.example.com/projects/../mcp",
    "https://design.example.com/mcp",
    "https://design.example.com/projects/5a0b/sync",
    "ftp://localhost/projects/5a0b",
    "design",
  ]) {
    expect(typeof readRemoteAddress(wrong)).toBe("string");
  }
});

test("an image is sent as its bytes, where an agent sends one", async () => {
  const address = readRemoteAddress(`http://127.0.0.1:${port}${BASE}`);
  if (typeof address === "string") throw new Error(address);
  const client = createRemoteClient(address, () => "od_ann");
  expect(await client.addImage(new Uint8Array(3))).toEqual({
    ok: true,
    src: "asset://ab",
    width: 2,
    height: 3,
  });
  expect(asked.at(-1)?.headers).toMatchObject({ "content-length": "3" });
  state.granted = false;
  expect(await client.addImage(new Uint8Array(3))).toEqual({
    ok: false,
    message: "No such project.",
  });
});

test("a token is on the disk encrypted, for its server, or not at all", async () => {
  const folder = await fs.mkdtemp(join(tmpdir(), "opendesign-tokens-"));
  try {
    const path = join(folder, "sub/servers.json");
    const vault = {
      safe: true,
      encryptString: (text: string) => Buffer.from([...text].toReversed().join("")),
      decryptString: (bytes: Buffer) => [...bytes.toString()].toReversed().join(""),
    };
    const [here, there] = ["https://a.example", "https://b.example"].map((origin) =>
      createSecretStore(path, origin, vault),
    );
    here!.keep("od_person_1");
    there!.keep("od_person_2");
    expect([here!.read(), there!.read()]).toEqual(["od_person_1", "od_person_2"]);
    expect(await fs.readFile(path, "utf8")).not.toContain("od_person");
    expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
    here!.forget();
    expect([here!.read(), there!.read()]).toEqual([null, "od_person_2"]);
    const open = createSecretStore(path, "https://c.example", { ...vault, safe: false });
    open.keep("od_person_3");
    expect(open.read()).toBeNull();
    expect(await fs.readFile(path, "utf8")).not.toContain("c.example");
    there!.forget();
    expect(await fs.readdir(join(folder, "sub"))).toEqual([]);
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test("with the access taken back, why a sign-in failed is said, and stays as the server is looked at", async () => {
  const one = link("od_ann");
  await one.start();
  await until(() => streams.length === 1);
  state.granted = false;
  streams.at(-1)!.destroy();
  await until(() => one.told.asks.length > 0);
  // The question says it by itself: there is nothing to add.
  expect(one.told.asks.at(-1)).toEqual({ message: null, busy: false, why: "removed" });
  await one.signIn("4HN8");
  const refused = one.told.asks.at(-1);
  expect(refused).toMatchObject({ busy: false, why: "removed" });
  expect(refused?.message).toContain("code");
  const before = asked.length;
  await until(() => asked.length > before + 4);
  expect(one.told.asks.at(-1)).toEqual(refused);
  // Wrong in the same way once more, it is answered all the same.
  const told = one.told.asks.length;
  one.pause();
  await one.signIn("4HN8-0VC5");
  expect(one.told.asks.slice(told)).toEqual([refused!]);
});

test("resumed while its link still lives, a server is waited for again once that link goes", async () => {
  const one = link("od_ann");
  await one.start();
  await until(() => streams.length === 1);
  one.pause();
  one.tryNow();
  streams.at(-1)!.destroy();
  await until(() => one.told.reached.length === 2);
  expect(one.now).not.toBeNull();
});
