// What it costs a view of a remote server to be up to date, in what travels: a design opened, a change
// made while it is looked at, one missed by a link that was cut, and a server that started again. As the
// text of the messages and answers, so the framing of the sockets, the images and the calls of agents are
// not in it. How long it takes, and the page's own files: `bun run cold-open`.

import {
  createSyncClient,
  serializeDocument,
  type SyncClient,
  type SyncTransport,
} from "@opendesign/core";
import { perfDocument } from "@opendesign/core/testing";
import { afterEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { type Remote, startRemote } from "./remote-fixtures.ts";
import { socketTransport, until } from "./sync-sockets.ts";

let remote: Remote | undefined;
afterEach(() => remote?.close());

type Traffic = { up: number; down: number; reads: number };

const noop = () => {};
const live = (...views: SyncClient[]) =>
  until(() => views.every(({ status }) => status.state === "live"));

/** `transport`, whose texts are counted, and that `cut` closes as a network does. */
function counted(transport: SyncTransport) {
  let traffic: Traffic = { up: 0, down: 0, reads: 0 };
  let drop = noop;
  /** What `cut` leaves: no link is made until `mend`. */
  let down = false;
  const counting: SyncTransport = {
    open(events) {
      const socket = transport.open({
        opened: events.opened,
        received(text) {
          traffic.down += text.length;
          events.received(text);
        },
        closed: events.closed,
      });
      drop = () => socket.close();
      if (down) drop();
      return {
        ...socket,
        send(text) {
          traffic.up += text.length;
          socket.send(text);
        },
      };
    },
    async get(path) {
      const answer = await transport.get(path);
      traffic.reads += answer.body.length;
      return answer;
    },
  };
  return {
    transport: counting,
    cut() {
      down = true;
      drop();
    },
    mend: () => void (down = false),
    /** What went through since the last time. */
    taken() {
      const taken = traffic;
      traffic = { up: 0, down: 0, reads: 0 };
      return taken;
    },
  };
}

/** A view of a design of `nodes` nodes, up to date in each way there is. */
async function costs(nodes: number) {
  const server = (remote = await startRemote());
  const { shop } = server.projects;
  const file = join(server.folder("shop"), "large.opendesign");
  const text = serializeDocument(
    perfDocument({ nodes, artboards: nodes / 50, shape: "mixed", seed: 1 }),
  );
  await fs.writeFile(file, text);
  const ann = server.token("person", "Ann", { shop: "write" });
  const agent = await server.agent(
    server.token("agent", "claude", { shop: "read" }).token,
    shop,
    "claude",
  );
  const listed = await agent.call("list_files");
  const [{ path }] = (listed.structuredContent as { files: { path: string }[] }).files as [
    { path: string },
  ];
  const wire = counted(socketTransport(`${server.url}/projects/${shop}`, ann.bearer));
  const view: SyncClient = createSyncClient({
    transport: wire.transport,
    timers: {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
    document: { path },
    features: ["write", "presence", "state"],
  });
  const other = server.view(ann.token, shop, path);
  try {
    await live(view, other);
    const opened = wire.taken();
    const [pageId = ""] = Object.keys(view.document?.pages ?? {});
    const nameIn = (of: SyncClient) => of.document?.pages[pageId]?.name;
    const rename = async (by: SyncClient, name: string) => {
      expect(await by.execute("renamePage", { pageId, name })).toMatchObject({ ok: true });
      await until(() => nameIn(view) === name && nameIn(other) === name);
    };
    const saved = async () => {
      expect(serializeDocument(view.document!)).toBe(await fs.readFile(file, "utf8"));
    };
    other.takeOver();
    await until(() => other.editor === "self");
    wire.taken();
    await rename(other, "Seen");
    const change = wire.taken();
    await saved();

    // One is missed: the revision tells, and what came of it is what the file has.
    wire.cut();
    await until(() => view.status.state === "connecting");
    const missed = other.execute("renamePage", { pageId, name: "Missed" });
    expect(await missed).toMatchObject({ ok: true });
    expect(nameIn(view)).toBe("Seen");
    wire.taken();
    wire.mend();
    await live(view);
    await until(() => nameIn(view) === "Missed");
    expect(view.revision).toBe(other.revision);
    const resumed = wire.taken();
    await saved();

    // And the other way: made while the link was down, it is sent once it is back.
    view.takeOver();
    await until(() => view.editor === "self");
    wire.cut();
    await until(() => view.status.state === "connecting");
    wire.taken();
    const mine = view.execute("renamePage", { pageId, name: "Mine" });
    wire.mend();
    expect(await mine).toMatchObject({ ok: true });
    await until(() => nameIn(other) === "Mine");
    const sent = wire.taken();
    await saved();

    // Another run of the server knows no view: the text is read again, by who may.
    const before = view.scope?.environment;
    await server.restart();
    await until(() => view.scope !== null && view.scope.environment !== before);
    await live(view, other);
    const restarted = wire.taken();
    expect(nameIn(view)).toBe("Mine");
    await saved();
    server.store.revoke(ann.id);
    await until(() => view.status.state !== "live");
    return { size: text.length, opened, change, resumed, sent, restarted };
  } finally {
    view.close();
    await server.close();
    remote = undefined;
  }
}

test("only what changed travels to a view that comes back, however large the design is", async () => {
  const all: Awaited<ReturnType<typeof costs>>[] = [];
  for (const nodes of [1_000, 5_000, 20_000]) {
    // oxlint-disable-next-line no-await-in-loop -- each has a server of its own
    all.push(await costs(nodes));
  }
  const [small, , large] = all;
  expect(large!.size).toBeGreaterThan(15 * small!.size);
  for (const { size, opened, restarted } of all) {
    // The text, once: at its opening, and for another run of the server.
    for (const { reads } of [opened, restarted]) {
      expect(reads).toBeGreaterThan(size);
      expect(reads).toBeLessThan(1.5 * size);
    }
  }
  for (const step of ["change", "resumed", "sent"] as const) {
    expect([step, all.map((each) => each[step].reads)]).toEqual([step, [0, 0, 0]]);
    const told = all.map((each) => each[step].up + each[step].down);
    expect(Math.max(...told)).toBeLessThan(4_096);
    // A few digits more in the numbers, and no more.
    expect(Math.max(...told) - Math.min(...told)).toBeLessThan(512);
  }
}, 60_000);
