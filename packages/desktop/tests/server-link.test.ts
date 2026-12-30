import { HOST_PATH, type HostList, SCHEMA_VERSION, SYNC_PROTOCOLS } from "@opendesign/core";
import {
  type ChannelPort,
  type HostIdentity,
  type NativeSide,
  runAppProcess,
} from "@opendesign/server";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createServerLink,
  isLocalAddress,
  localOrigin,
  type ServerLinkOptions,
} from "../src/server-link.ts";

const native: NativeSide = {
  renderer: {
    capture: async () => ({ ok: false, reason: "render-failed", message: "No window here." }),
    measure: async () => ({ ok: true, elements: [] }),
    accessibility: async () => ({ ok: true, rendered: true, nodes: [] }),
    print: async () => ({ ok: true, bytes: new Uint8Array(), pages: [] }),
  },
  shrink: async (png) => png,
  trash: async () => undefined,
  agentOpened: async () => undefined,
  settle: async () => null,
  resume: () => undefined,
  closed: () => undefined,
  report: () => undefined,
};

const IDENTITY: HostIdentity = {
  name: "agentdesign",
  version: "0.1.0",
  protocols: [...SYNC_PROTOCOLS],
  schema: SCHEMA_VERSION,
  environment: "theirs",
  kind: "folder",
  folder: "/designs",
};

let base: string;
const programs: Server[] = [];
/** The processes started and not ended. */
let running: { crash(): void }[];
let links: ReturnType<typeof createServerLink>[];

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-link-")));
  [running, links] = [[], []];
});
afterEach(async () => {
  await Promise.all(links.map((one) => one.quit([])));
  await Promise.all(programs.splice(0).map(stop));
  await fs.rm(base, { recursive: true, force: true });
});

const stop = (server: Server) =>
  new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });

/** A program that says it is `identity`, or anything else, on `port`. */
async function program(identity: unknown, port = 0): Promise<{ server: Server; port: number }> {
  const server = createServer((req, res) => {
    if (req.url === HOST_PATH) res.end(JSON.stringify(identity));
    else res.writeHead(200).flushHeaders();
  });
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  programs.push(server);
  return { server, port: (server.address() as AddressInfo).port };
}

/** The server of the app in this process: two ends, each message cloned as between two. */
function spawn(): ReturnType<ServerLinkOptions["spawn"]> {
  const heard: Record<"app" | "server", (message: unknown) => void> = {
    app: () => undefined,
    server: () => undefined,
  };
  const exits: (() => void)[] = [];
  let over = false;
  const end = () => {
    if (over) return;
    over = true;
    running = running.filter((one) => one !== mine);
    for (const exit of exits) exit();
  };
  const port = (own: "app" | "server", other: "app" | "server"): ChannelPort => ({
    postMessage(message) {
      const cloned: unknown = structuredClone(message);
      setImmediate(() => over || heard[other](cloned));
    },
    onMessage: (listener) => void (heard[own] = listener),
  });
  const mine = { crash: end };
  running.push(mine);
  runAppProcess(port("server", "app"), { exit: () => setImmediate(end) });
  return {
    port: port("app", "server"),
    onExit: (listener) => void exits.push(listener),
    kill: end,
  };
}

function link(options: Partial<ServerLinkOptions> & { port?: number } = {}) {
  const { port = 0, ...given } = options;
  const told = {
    asked: [] as string[],
    reached: [] as [owned: boolean, again: boolean][],
    reports: [] as string[],
    withdrawn: [] as string[],
    failures: [] as string[],
    changed: [] as HostList[],
  };
  const made = createServerLink({
    settings: {
      version: "0.1.0",
      port,
      assets: join(base, "assets"),
      fonts: join(base, "fonts"),
      thumbnails: join(base, "thumbnails"),
      record: join(base, "projects.json"),
      folder: base,
    },
    native,
    spawn,
    join: null,
    async askToJoin(_identity, origin) {
      told.asked.push(origin);
      return true;
    },
    onReached: ({ owned }, again) => void told.reached.push([owned, again]),
    report: (message) => void told.reports.push(message),
    withdraw: (message) => void told.withdrawn.push(message),
    onFailed: (message) => void told.failures.push(message),
    onChanged: (list) => void told.changed.push(list),
    retryMs: 5,
    ...given,
  });
  links.push(made);
  return Object.assign(made, { told });
}

async function until(isSo: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!isSo()) {
    if (Date.now() > deadline) throw new Error("It did not happen.");
    // oxlint-disable-next-line no-await-in-loop -- looks again a moment later
    await Bun.sleep(2);
  }
}

describe("a server of the window's own", () => {
  test("starts, answers, tells what changes, and ends with the window", async () => {
    const own = link();
    const reached = own.reach();
    await own.start();
    expect(await reached).toBe(own.now);
    expect(own.now).toMatchObject({ owned: true, agents: { on: true } });
    expect(await own.now?.client.act("folder", { path: base })).toEqual({ ok: true });
    const added = await own.now?.client.act("new", {});
    if (added?.ok !== true) throw new Error("no file");
    const { id: document } = added.document;
    expect(await own.now?.client.act("rename", { document, name: "b" })).toEqual({ ok: true });
    await until(() => own.told.changed.includes("files"));
    expect(running).toHaveLength(1);
    expect(await own.quit([])).toEqual({ ok: true });
    await until(() => running.length === 0);
    // It was asked to end: none is started in its place.
    expect(own.told.reached).toEqual([[true, false]]);
    expect(own.told.reports).toEqual([]);
  });

  test("on a port another program has, it works, and says why agents cannot reach it", async () => {
    const { port } = await program({ name: "another" });
    const own = link({ port });
    await own.start();
    expect(own.now).toMatchObject({ owned: true, agents: { on: false, reason: "port-taken" } });
    expect(own.told.asked).toEqual([]);
  });

  test("beside the server of another window, which ends with it, nothing is to join", async () => {
    const { port } = await program({ ...IDENTITY, kind: "app" });
    const own = link({ port });
    await own.start();
    expect(own.told.asked).toEqual([]);
    expect(own.now?.owned).toBe(true);
  });

  test("that cannot start leaves the window with none, and it says why", async () => {
    await fs.writeFile(join(base, "assets"), "a file");
    const own = link();
    await own.start();
    expect(await own.reach()).toBeNull();
    expect(own.told.failures[0]).toStartWith("agentdesign could not start its server: ");
    expect(running).toEqual([]);
  });

  test("that stops by itself is started again; one that keeps stopping is not", async () => {
    const own = link();
    await own.start();
    const first = own.now?.environment;
    for (let starts = 2; starts <= 4; starts++) {
      running[0]?.crash();
      expect(own.now).toBeNull();
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await own.reach();
    }
    expect(own.now?.environment).not.toBe(first as string);
    expect(own.told.reached).toEqual([
      [true, false],
      [true, true],
      [true, true],
      [true, true],
    ]);
    expect(own.told.reports).toHaveLength(3);
    running[0]?.crash();
    expect(await own.reach()).toBeNull();
    expect(own.told.failures[0]).toContain("keeps stopping");
  });

  test("that does not end in time is said to, and the window may go on with it", async () => {
    let quits = 0;
    const own = link({
      quitTimeoutMs: 20,
      spawn() {
        const process = spawn();
        const { port } = process;
        return {
          ...process,
          port: {
            ...port,
            postMessage(message) {
              if ((message as { type: string }).type === "quit" && ++quits === 1) return;
              port.postMessage(message);
            },
          },
        };
      },
    });
    await own.start();
    expect(await own.quit([])).toEqual({
      ok: false,
      unsaved: [],
      message: "it does not answer.",
    });
    expect((await own.now?.client.identity())?.ok).toBe(true);
    // The window goes elsewhere all the same: it leaves no process behind.
    own.drop();
    expect(running).toEqual([]);
    await Bun.sleep(20);
    expect([running, own.told.reached.length, await own.reach()]).toEqual([[], 1, null]);
  });

  test("left while it starts, it keeps nobody waiting for it", async () => {
    const own = link();
    void own.start();
    const reaching = own.reach();
    expect((await own.quit([])).ok).toBe(true);
    expect(await reaching).toBeNull();
  });
});

describe("a server that was there", () => {
  test("is joined when the person says so, and left as it is", async () => {
    const theirs = await program(IDENTITY);
    const joined = link({ port: theirs.port });
    await joined.start();
    const origin = `http://127.0.0.1:${theirs.port}`;
    expect(joined.told.asked).toEqual([origin]);
    expect(joined.now).toMatchObject({
      owned: false,
      environment: "theirs",
      agents: { on: true, url: `${origin}/mcp` },
    });
    expect(running).toEqual([]);
    expect(await joined.quit([])).toEqual({ ok: true });
    expect(theirs.server.listening).toBe(true);
  });

  test("refused by the person, the window has its own", async () => {
    const { port } = await program(IDENTITY);
    const own = link({ port, askToJoin: async () => false });
    await own.start();
    expect(own.now).toMatchObject({ owned: true, agents: { on: false } });
  });

  test("of another version, it is never offered, and the reason is said", async () => {
    const others = [
      { ...IDENTITY, version: "9.0.0", protocols: [99] },
      { ...IDENTITY, version: "0.0.9", schema: SCHEMA_VERSION - 1 },
    ];
    for (const identity of others) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const { port } = await program(identity);
      const own = link({ port });
      // oxlint-disable-next-line no-await-in-loop -- as above
      await own.start();
      expect(own.told.asked).toEqual([]);
      expect(own.now?.owned).toBe(true);
      const agents = own.now?.agents;
      expect(agents?.on === false && agents.message).toContain(`it is version ${identity.version}`);
    }
  });

  test("that is another one by the time the person says so is not joined", async () => {
    const theirs = await program(IDENTITY);
    const own = link({
      port: theirs.port,
      async askToJoin() {
        await stop(theirs.server);
        await program({ ...IDENTITY, folder: "/others" }, theirs.port);
        return true;
      },
    });
    await own.start();
    expect(own.now?.owned).toBe(true);
    const agents = own.now?.agents;
    expect(agents?.on === false && agents.message).toContain("/others");
  });

  test("that stops is not replaced by one of a window, nor by one of another folder", async () => {
    const theirs = await program(IDENTITY);
    const joined = link({ port: theirs.port });
    await joined.start();
    await stop(theirs.server);
    await until(() => joined.now === null);
    for (const [other, why] of [
      [{ ...IDENTITY, kind: "app" }, "another agentdesign window"],
      [{ ...IDENTITY, folder: "/others" }, "/others"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const { server } = await program(other, theirs.port);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await until(() => joined.now !== null || joined.told.reports.at(-1)!.includes(why));
      expect(joined.now).toBeNull();
      // oxlint-disable-next-line no-await-in-loop -- as above
      await stop(server);
    }
    await program({ ...IDENTITY, environment: "again" }, theirs.port);
    expect(await joined.reach()).toMatchObject({ environment: "again" });
  });

  test("that stops is waited for, and only one like it takes its place", async () => {
    const theirs = await program(IDENTITY);
    const joined = link({ port: theirs.port });
    await joined.start();
    await stop(theirs.server);
    await until(() => joined.now === null);
    const stranger = await program({ name: "another" }, theirs.port);
    await until(() => joined.told.reports.some((said) => said.includes("is not used")));
    expect(joined.now).toBeNull();
    await stop(stranger.server);
    await program({ ...IDENTITY, environment: "again" }, theirs.port);
    expect(await joined.reach()).toMatchObject({ owned: false, environment: "again" });
    expect(joined.told.reached).toEqual([
      [false, false],
      [false, true],
    ]);
    // Nothing of the window's own was started meanwhile.
    expect(running).toEqual([]);
    // It is back: that it was waited for, and what was there instead, are no longer true.
    expect(joined.told.reports).toHaveLength(2);
    expect(joined.told.withdrawn).toEqual(joined.told.reports);
  });

  test("that stopped keeps nobody waiting for it once the window left it", async () => {
    const theirs = await program(IDENTITY);
    const joined = link({ port: theirs.port });
    await joined.start();
    await stop(theirs.server);
    await until(() => joined.now === null);
    const reaching = joined.reach();
    await joined.quit([]);
    expect(await reaching).toBeNull();
  });
});

describe("--join", () => {
  test("of another window's own server, gives a window of its own that says why", async () => {
    const { port } = await program({ ...IDENTITY, kind: "app" });
    const own = link({ join: `http://127.0.0.1:${port}` });
    await own.start();
    expect(own.now?.owned).toBe(true);
    expect(own.told.reports[0]).toContain("another agentdesign window");
  });

  test("joins without asking, whatever the agents' port", async () => {
    const { port } = await program(IDENTITY);
    const joined = link({ join: `http://localhost:${port}/mcp` });
    await joined.start();
    expect(joined.now?.owned).toBe(false);
    expect(joined.told.asked).toEqual([]);
  });

  test("of nothing, or of no server of this machine, gives a window of its own that says why", async () => {
    const { server, port } = await program(IDENTITY);
    await stop(server);
    for (const [address, why] of [
      [`http://127.0.0.1:${port}`, "Nothing listens"],
      ["designs", "is not the address of a server of this machine"],
    ] as const) {
      const own = link({ join: address });
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await own.start();
      expect(own.now?.owned).toBe(true);
      expect(own.told.reports[0]).toContain(why);
    }
  });

  test("takes an address of this machine alone", () => {
    expect(localOrigin("http://127.0.0.1:7431/mcp")).toBe("http://127.0.0.1:7431");
    expect(localOrigin("http://localhost:1")).toBe("http://localhost:1");
    for (const other of [
      "https://127.0.0.1:1",
      "http://127.0.0.1.example.com:1",
      "http://192.168.0.2:1",
      "file:///etc/passwd",
      "7431",
    ]) {
      expect(localOrigin(other)).toBeNull();
    }
  });

  test("one that asks for a server elsewhere, however wrong, never becomes one of this machine", () => {
    for (const local of [
      "http://127.0.0.1:7431",
      "http://localhost:1/mcp",
      "127.0.0.1:1",
      "7431",
    ]) {
      expect(isLocalAddress(local)).toBe(true);
    }
    for (const other of [
      "https://design.example.com",
      "https://design.example.com/projects/0a",
      "HTTPS://design.example.com",
      "http://design.example.com",
      "http://192.168.0.2:7431",
      "design.example.com",
      "100.64.1.2:7431",
      "http://design.example.com/projects/0a",
      "design.example.com/projects/0a",
      "http://127.0.0.1:7431/projects/0a",
      "https:/typo",
    ]) {
      expect(isLocalAddress(other)).toBe(false);
    }
  });
});
