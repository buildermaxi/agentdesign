import { connectAgent } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppChannel, type ChannelPort, createAppChannel } from "../src/app-channel.ts";
import type { NativeSide } from "../src/app-host.ts";
import { runAppProcess } from "../src/app-process.ts";
import { createHostClient } from "../src/host-client.ts";
import { newDocument } from "../src/new-document.ts";
import { until } from "./sync-sockets.ts";

/** Two ends in one process: each message is cloned, as between two. */
function createPorts(): [ChannelPort, ChannelPort] {
  const listeners: [((message: unknown) => void)?, ((message: unknown) => void)?] = [];
  const end = (own: 0 | 1): ChannelPort => ({
    postMessage(message) {
      const cloned: unknown = structuredClone(message);
      setImmediate(() => listeners[own === 0 ? 1 : 0]?.(cloned));
    },
    onMessage: (listener) => void (listeners[own] = listener),
  });
  return [end(0), end(1)];
}

let base: string;
let app: AppChannel;
let exits: number;
let asked: string[];
const native: NativeSide = {
  renderer: {
    capture: async () => ({ ok: false, reason: "render-failed", message: "No window here." }),
    measure: async () => ({ ok: true, elements: [] }),
    accessibility: async () => ({ ok: true, rendered: true, nodes: [] }),
    print: async () => ({ ok: true, bytes: new Uint8Array(), pages: [] }),
  },
  shrink: async (png) => png,
  async trash(path) {
    asked.push(`trash ${path}`);
    throw new Error("The Trash is full.");
  },
  async show({ id, path }) {
    asked.push(`show ${path}`);
    app.shown(id);
  },
  settle: async () => null,
  resume: ({ path }) => void asked.push(`resume ${path}`),
  closed: ({ path }) => void asked.push(`closed ${path}`),
  report: (message) => void asked.push(message),
};

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-app-process-")));
  [exits, asked] = [0, []];
  const [here, there] = createPorts();
  app = createAppChannel(here, native);
  runAppProcess(there, { exit: () => void exits++ });
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

const start = (folder = base) =>
  app.start({
    version: "0.1.0",
    port: 0,
    assets: join(folder, "assets"),
    fonts: join(folder, "fonts"),
    thumbnails: join(folder, "thumbnails"),
    record: join(folder, "projects.json"),
    folder: base,
  });

test("the server starts, asks the window for what only it can do, and ends with it", async () => {
  const started = await start();
  if (!started.ok) throw new Error(started.message);
  const client = createHostClient(started.origin);
  const identity = await client.identity();
  expect(identity).toMatchObject({ ok: true, identity: { environment: started.environment } });

  const path = join(base, "a.opendesign");
  await fs.writeFile(path, newDocument().text);
  const agent = await connectAgent(`${started.origin}/mcp`, "tester");
  await agent.call("open_file", { path });
  expect(asked).toEqual([`show ${path}`]);
  const info = await agent.call("get_document_info", {});
  expect(info.structuredContent).toMatchObject({ document: { path } });
  await agent.close();

  // A failure of the window's comes back as one.
  const other = join(base, "b.opendesign");
  await fs.writeFile(other, newDocument().text);
  await client.list("files");
  expect(await client.act("trash", { paths: [other] })).toEqual({
    message: "Could not move b.opendesign (The Trash is full.) to the Trash.",
  });

  const ended = Promise.withResolvers<void>();
  client.listen(() => undefined, ended.resolve);
  expect(await app.quit([])).toEqual({ ok: true });
  await ended.promise;
  await until(() => exits === 1);
});

test("a server that cannot start says why, and one that died answers nothing more", async () => {
  await fs.writeFile(join(base, "file"), "");
  const refused = await start(join(base, "file"));
  expect(refused).toMatchObject({ ok: false });
  const quitting = app.quit([]);
  app.ended("It crashed.");
  expect(await quitting).toEqual({ ok: false, unsaved: [], message: "It crashed." });
  expect(await start()).toEqual({ ok: false, message: "It crashed." });
  // Nothing is left of it to save.
  expect(await app.quit([])).toEqual({ ok: true });
});
