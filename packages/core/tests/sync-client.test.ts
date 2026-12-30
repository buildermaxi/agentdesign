// The client against a host the test plays, message by message: what a real one never sends, or only
// by bad luck. With the real host: `packages/server/tests/sync-hub.test.ts`.

import { beforeEach, describe, expect, test } from "bun:test";
import {
  createDocument,
  createSession,
  createSyncClient,
  type Document,
  type SyncClient,
  type SyncClientOptions,
  type SyncSocketEvents,
  type SyncStatus,
} from "../src/index.ts";

const session = createSession({ document: createDocument(), sessionSuffix: "file" });
const page = session.execute("createPage", { name: "0" }, { author: { kind: "human" }, time: 0 });
if (!page.ok) throw new Error(page.message);
const { pageId } = page.output;
const TEXT = session.serialize();

type Message = Record<string, unknown>;
type Socket = { events: SyncSocketEvents; sent: Message[]; closed: boolean; unsent: number };

let sockets: Socket[];
/** The reads asked and not answered. */
let reads: { path: string; answer(status: number, body: unknown): Promise<void> }[];
let timers: Map<number, { run: () => void; at: number }>;
let now: number;
let statuses: SyncStatus[];
let resets: Document[];
let client: SyncClient;

const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
const socket = () => sockets.at(-1) as Socket;
/** The operations sent on the link of now. */
const operations = () => socket().sent.filter(({ type }) => type === "operation");
const tell = (message: Message, to = socket()) => to.events.received(JSON.stringify(message));

/** Runs the timers due within `ms`, once what was sent has left, unless the link is `slow`. */
function pass(ms: number, slow = false): void {
  if (!slow) for (const each of sockets) each.unsent = 0;
  const until = now + ms;
  for (;;) {
    const [next] = [...timers].toSorted(([, a], [, b]) => a.at - b.at);
    if (next === undefined || next[1].at > until) break;
    timers.delete(next[0]);
    now = next[1].at;
    next[1].run();
  }
  now = until;
}

function start(options: Partial<SyncClientOptions> = {}): void {
  sockets = [];
  reads = [];
  timers = new Map();
  now = 0;
  statuses = [];
  resets = [];
  let numbered = 0;
  client = createSyncClient({
    document: { path: "/a" },
    features: ["write", "presence"],
    ...options,
    onStatus: (status) => statuses.push(status),
    onReset: (document) => resets.push(document),
    timers: {
      setTimeout: (run, ms) => {
        timers.set(++numbered, { run, at: now + ms });
        return numbered;
      },
      clearTimeout: (timer) => void timers.delete(timer as number),
    },
    transport: {
      open(events) {
        const opened: Socket = { events, sent: [], closed: false, unsent: 0 };
        sockets.push(opened);
        return {
          // As a browser's: what was just sent has not left yet.
          send(text) {
            opened.sent.push(JSON.parse(text) as Message);
            opened.unsent += text.length;
          },
          close: () => void (opened.closed = true),
          unsent: () => opened.unsent,
        };
      },
      get: (path) =>
        new Promise((resolve) => {
          reads.push({
            path,
            async answer(status, body) {
              resolve({ status, body: typeof body === "string" ? body : JSON.stringify(body) });
              await settled();
            },
          });
        }),
    },
  });
}
beforeEach(() => start());

const WELCOME = {
  type: "welcome",
  protocol: 2,
  features: ["write", "presence"],
  environment: "e",
  document: "d",
  generation: 1,
  view: "v",
  path: "/a",
  revision: 0,
  resumed: false,
};
const snapshot = (fields: object = {}) => ({
  environment: "e",
  document: "d",
  generation: 1,
  revision: 0,
  text: TEXT,
  ...fields,
});
/** Change `revision`: the page is named after it. */
const change = (revision: number, fields: object = {}, generation = 1) => ({
  type: "change",
  generation,
  change: {
    revision,
    author: { kind: "human" },
    patches: [{ op: "update", path: ["pages", pageId, "name"], value: String(revision) }],
    n: null,
    ...fields,
  },
});
const name = () => client.document?.pages[pageId]?.name;
const rename = (to: string) => client.execute("renamePage", { pageId, name: to });
const result = (n: number, revision: number | null) => ({
  type: "result",
  n,
  outcome: { ok: true, revision, output: {} },
});

async function join(): Promise<void> {
  socket().events.opened();
  tell(WELCOME);
  await reads.pop()?.answer(200, snapshot());
  expect(client.status.state).toBe("live");
}
/** The link goes, and another is made. */
function again(): void {
  socket().events.closed();
  pass(10_000);
  socket().events.opened();
}

test("a document renamed is asked for again at its path of now", async () => {
  start({ features: ["write", "presence", "state"] });
  socket().events.opened();
  tell({ ...WELCOME, features: ["write", "presence", "state"] });
  await reads.pop()?.answer(200, snapshot());
  const state = {
    path: "/b",
    canUndo: false,
    canRedo: false,
    unsaved: false,
    saveError: null,
    working: [],
    claims: [],
    comments: [],
  };
  tell({ type: "state", generation: 1, state });
  again();
  expect(socket().sent[0]).toMatchObject({ document: { id: "d", path: "/b" } });
});

describe("changes", () => {
  test("that come twice, late or in another order are applied once, in theirs", async () => {
    await join();
    for (const revision of [2, 1, 1, 4, 2, 3]) tell(change(revision));
    expect([client.revision, name()]).toEqual([4, "4"]);
    tell(change(1));
    expect([client.revision, name()]).toEqual([4, "4"]);
    pass(5_000);
    expect(sockets).toHaveLength(1);
  });

  test("one missing is asked for again, whether another or only a `beat` tells of it", async () => {
    await join();
    tell(change(2));
    expect(name()).toBe("0");
    pass(3_000);
    expect(sockets).toHaveLength(2);
    expect(sockets[0]?.closed).toBe(true);
    socket().events.opened();
    expect(socket().sent[0]).toMatchObject({
      type: "hello",
      environment: "e",
      document: { id: "d", path: "/a" },
      resume: { view: "v", generation: 1, revision: 0 },
    });
    tell({ ...WELCOME, revision: 2, resumed: true });
    tell(change(1));
    tell(change(2));
    expect([client.status.state, name(), reads.length]).toEqual(["live", "2", 0]);

    tell({ type: "beat", generation: 1, revision: 3 });
    expect(socket().sent.at(-1)).toEqual({ type: "beat" });
    pass(3_000);
    expect(sockets).toHaveLength(3);
    // The former link says one last thing: nobody listens.
    tell(change(3), sockets[1]);
    expect(name()).toBe("2");
  });

  test("one that does not fit has the text read again, not half applied", async () => {
    await join();
    tell(
      change(1, {
        patches: [
          { op: "update", path: ["pages", pageId, "name"], value: "Half" },
          { op: "remove", path: ["nodes", "nobody"] },
        ],
      }),
    );
    expect(name()).toBe("0");
    pass(1_000);
    socket().events.opened();
    expect(socket().sent[0]).toMatchObject({ resume: { view: "v", revision: null } });
    tell({ ...WELCOME, revision: 1 });
    await reads.pop()?.answer(200, snapshot({ revision: 1 }));
    expect([client.revision, client.status.state]).toEqual([1, "live"]);
  });

  test("are kept while the text is read, and the text is used from its own revision", async () => {
    socket().events.opened();
    tell({ ...WELCOME, revision: 3 });
    for (const revision of [4, 5, 6]) tell(change(revision));
    expect(client.document).toBe(null);
    await reads.pop()?.answer(200, snapshot({ revision: 5 }));
    expect([client.revision, name()]).toEqual([6, "6"]);
  });
});

describe("the text", () => {
  test("of another opening, refused or that never comes is asked again", async () => {
    socket().events.opened();
    tell(WELCOME);
    const expectRetry = () => {
      expect(socket().closed).toBe(true);
      pass(10_000);
      socket().events.opened();
      tell(WELCOME);
    };
    await reads.pop()?.answer(409, "");
    expectRetry();
    await reads.pop()?.answer(200, "{");
    expectRetry();
    await reads.pop()?.answer(200, snapshot({ generation: 2 }));
    expectRetry();
    for (let i = 0; i < 4; i++) {
      pass(15_000);
      if (!socket().closed) tell({ type: "beat", generation: 1, revision: 0 });
    }
    expectRetry();
    expect(client.document).toBe(null);
    await reads.pop()?.answer(200, snapshot());
    expect(client.status.state).toBe("live");
  });

  test("late, after the file was read again, is not shown", async () => {
    socket().events.opened();
    tell(WELCOME);
    const [first] = reads;
    tell({ type: "reopened", generation: 2, revision: 0 });
    // Told twice, then of one before.
    tell({ type: "reopened", generation: 2, revision: 0 });
    tell({ type: "reopened", generation: 1, revision: 0 });
    expect(reads.map(({ path }) => path)).toEqual([
      "/sync/documents/d/1/snapshot?view=v",
      "/sync/documents/d/2/snapshot?view=v",
    ]);
    await first?.answer(200, snapshot());
    expect(client.document).toBe(null);
    tell(change(1, {}, 1));
    tell(change(1, {}, 2));
    await reads[1]?.answer(200, snapshot({ generation: 2 }));
    expect([client.scope?.generation, client.revision, name()]).toEqual([2, 1, "1"]);
  });

  test("that is no document ends it all: another try would give the same", async () => {
    socket().events.opened();
    tell(WELCOME);
    await reads.pop()?.answer(200, snapshot({ text: "{}" }));
    expect(client.status).toMatchObject({ state: "failed", reason: "invalid-message" });
    expect(timers.size).toBe(0);
  });
});

describe("what was asked", () => {
  test("during a new reading of the text is not lost, nor what waits for its change", async () => {
    await join();
    const waiting = rename("1");
    tell(result(1, 7));
    again();
    tell({ ...WELCOME, revision: 9 });
    // The document shown is the former one: the host will tell whether this goes over it.
    const asked = rename("Mine");
    expect(client.pending).toBe(2);
    // Answered already, the first is not asked again.
    expect(operations()).toMatchObject([{ n: 2, base: 0, generation: 1 }]);
    await reads.pop()?.answer(200, snapshot({ revision: 9 }));
    expect(await waiting).toEqual({ ok: true, revision: 7, output: {} });
    tell(result(2, null));
    expect(await asked).toMatchObject({ ok: true });
    expect(client.pending).toBe(0);
  });

  test("is asked again with the same words, in the same order", async () => {
    await join();
    void rename("One");
    void rename("Two");
    const before = operations();
    again();
    tell({ ...WELCOME, resumed: true });
    void client.undo();
    const after = operations();
    expect(after.slice(0, 2)).toEqual(before);
    expect(after.map(({ n }) => n)).toEqual([1, 2, 3]);
  });

  test("over the document of a former host is never asked of another: it would go over the unseen", async () => {
    const elsewhere = { environment: "e2", view: "v2" };
    await join();
    again();
    tell({ ...WELCOME, ...elsewhere });
    // The former document is still shown, and the new one's generation is 1 as well.
    const whileRead = rename("While the text is read");
    expect(operations()).toEqual([]);
    expect(await whileRead).toMatchObject({ reason: "expired-generation" });
    socket().events.closed();
    const without = rename("With no link");
    pass(10_000);
    socket().events.opened();
    tell({ ...WELCOME, ...elsewhere });
    expect(operations()).toEqual([]);
    expect(await without).toMatchObject({ reason: "expired-generation" });
    await reads.pop()?.answer(200, snapshot({ environment: "e2" }));
    expect(client.drafts.map(({ n }) => n)).toEqual([1, 2]);
    void rename("Now");
    expect(operations()).toMatchObject([{ n: 3 }]);
  });

  test("from `onDraft` goes after what was asked before it", async () => {
    start({
      onDraft: ({ n }) => void (n === 1 && client.execute("renamePage", { pageId, name: "3" })),
    });
    await join();
    void rename("1");
    socket().events.closed();
    void rename("2");
    pass(10_000);
    socket().events.opened();
    // The host forgot the view: the first may have been made, the second was never sent.
    tell({ ...WELCOME, view: "v2" });
    expect(operations().map(({ n }) => n)).toEqual([2, 3]);
  });

  test("ends when the view is left: only what was sent may have been made", async () => {
    await join();
    const sent = rename("Sent");
    socket().events.closed();
    const unsent = rename("Not sent");
    client.close();
    expect(await sent).toMatchObject({ reason: "uncertain" });
    expect(await unsent).toMatchObject({ reason: "unavailable" });
    expect(
      client.drafts.map(({ operation }) => operation.kind === "command" && operation.input),
    ).toMatchObject([{ name: "Sent" }, { name: "Not sent" }]);
    expect(await rename("After")).toMatchObject({ reason: "unavailable" });
    expect(client.status.state).toBe("closed");
    pass(100_000);
    expect(sockets).toHaveLength(1);
  });

  test("with an answer of another command, the host makes no sense", async () => {
    await join();
    const asked = client.execute("createPage", { name: "New" });
    tell(result(1, 1));
    expect(client.status).toMatchObject({ state: "failed", reason: "invalid-message" });
    expect(await asked).toMatchObject({ reason: "uncertain" });
  });
});

const beats = (count: number, slow = false) => {
  for (let i = 0; i < count; i++) {
    pass(15_000, slow);
    tell({ type: "beat", generation: 1, revision: 0 });
  }
};

describe("the link", () => {
  test("is made again when the host is at a later opening than the one it told of", async () => {
    for (const late of [change(1, {}, 2), { type: "beat", generation: 2, revision: 0 }]) {
      start();
      // oxlint-disable-next-line no-await-in-loop -- one client at a time
      await join();
      tell(late);
      pass(1_000);
      expect(sockets).toHaveLength(2);
    }
  });

  test("hidden pages only announce their visibility once negotiated, including after reconnect", async () => {
    start({ features: ["presence", "visibility"] });
    await join();
    client.focus("hidden");
    expect(socket().sent.at(-1)).toEqual({ type: "focus", focused: false });
    again();
    expect(socket().sent[0]).toMatchObject({ type: "hello", focused: false });
    tell({ ...WELCOME, resumed: true, features: ["presence", "visibility"] });
    expect(socket().sent[1]).toEqual({ type: "focus", focused: "hidden" });
    client.focus(false);
    expect(socket().sent.at(-1)).toEqual({ type: "focus", focused: false });
  });

  test("a look that changes while it is made is told", async () => {
    socket().events.opened();
    client.focus(false);
    client.focus(true);
    client.focus(false);
    tell(WELCOME);
    expect(socket().sent.slice(1)).toEqual([{ type: "focus", focused: false }]);
    await reads.pop()?.answer(200, snapshot());
    again();
    client.focus(true);
    client.focus(false);
    tell({ ...WELCOME, resumed: true });
    expect(socket().sent.map(({ type }) => type)).toEqual(["hello", "selection"]);
  });

  test("is made again later and later, and at once after one that worked", async () => {
    const waits: number[] = [];
    for (let i = 0; i < 8; i++) {
      const from = now;
      socket().events.closed();
      while (socket().closed || sockets.length === i + 1) pass(10);
      waits.push(now - from);
    }
    expect(waits).toEqual([250, 500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
    await join();
    const count = sockets.length;
    socket().events.closed();
    pass(250);
    expect(sockets).toHaveLength(count + 1);
    // The first says that the first try failed, the next that a server is there.
    expect(statuses).toEqual([
      { state: "connecting", stuck: "link" },
      { state: "connecting", linked: true },
      { state: "live" },
      { state: "connecting", stuck: "link" },
    ]);
  });

  test("silent for too long is dead", async () => {
    await join();
    for (let i = 0; i < 5; i++) {
      pass(15_000);
      tell({ type: "beat", generation: 1, revision: 0 });
    }
    expect(sockets).toHaveLength(1);
    pass(40_000);
    expect(sockets.length).toBeGreaterThan(1);
  });

  test("that takes minutes to carry a long operation is not dead, nor asked for it again", async () => {
    await join();
    void rename("Long");
    beats(20, true);
    expect(sockets).toHaveLength(1);
    // It has left: from now on its answer is late.
    beats(5);
    expect(sockets.length).toBeGreaterThan(1);
  });

  test("ends for good when it is refused, but for a host that is stopping", async () => {
    socket().events.opened();
    tell({ type: "refused", reason: "unavailable", message: "" });
    // It was reached: the network is not what fails.
    expect(client.status).toEqual({ state: "connecting", stuck: "text" });
    pass(1_000);
    expect(sockets).toHaveLength(2);
    socket().events.opened();
    tell({ type: "refused", reason: "unsupported-protocol", message: "Update.", more: 1 });
    expect(client.status).toMatchObject({ reason: "unsupported-protocol", message: "Update." });
    pass(100_000);
    expect(sockets).toHaveLength(2);
  });

  test("the selection and the look are told again on a new one, and nothing when not granted", async () => {
    await join();
    client.select([pageId]);
    client.focus(false);
    again();
    expect(socket().sent[0]).toMatchObject({ focused: false });
    tell({ ...WELCOME, resumed: true });
    expect(socket().sent.at(-1)).toEqual({ type: "selection", generation: 1, nodeIds: [pageId] });
    again();
    tell({ ...WELCOME, resumed: true, features: [] });
    client.select([]);
    client.focus(true);
    expect(socket().sent).toHaveLength(1);
    expect(await rename("Mine")).toMatchObject({ reason: "not-allowed" });
  });

  test("made again as the machine wakes takes the place of one that seems fine, and loses nothing", async () => {
    await join();
    const slept = socket();
    const renamed = rename("Mine");
    client.retry();
    expect([slept.closed, sockets.length]).toEqual([true, 2]);
    expect(client.status).toEqual({ state: "connecting" });
    // What the former one still brings is of nobody.
    tell(change(1), slept);
    slept.events.closed();
    expect([client.revision, sockets.length]).toEqual([0, 2]);
    socket().events.opened();
    expect(socket().sent[0]).toMatchObject({ resume: { view: "v", generation: 1, revision: 0 } });
    tell({ ...WELCOME, resumed: true });
    expect(operations().map(({ n }) => n)).toEqual([1]);
    tell(change(1, { n: 1 }));
    tell(result(1, 1));
    expect(await renamed).toMatchObject({ ok: true });
    expect(reads).toEqual([]);
  });

  test("left while nobody may come in is asked for by nothing, and made at once after", async () => {
    await join();
    client.pause();
    expect(socket().closed).toBe(true);
    void rename("Meanwhile");
    pass(10 * 60_000);
    expect(sockets).toHaveLength(1);
    client.retry();
    expect(sockets).toHaveLength(2);
    socket().events.opened();
    tell({ ...WELCOME, resumed: true });
    expect(operations()).toHaveLength(1);
    // Over for good, neither makes one.
    client.close();
    client.pause();
    client.retry();
    pass(60_000);
    expect(sockets).toHaveLength(2);
  });

  test("says where it stops: no way to the host, or no text through one that is there", async () => {
    socket().events.closed();
    expect(client.status).toEqual({ state: "connecting", stuck: "link" });
    pass(250);
    socket().events.opened();
    tell(WELCOME);
    await reads.pop()?.answer(502, "");
    expect(client.status).toEqual({ state: "connecting", stuck: "text" });
    pass(500);
    socket().events.opened();
    tell(WELCOME);
    // Told once, however many times it fails the same way.
    await reads.pop()?.answer(502, "");
    expect(statuses).toEqual([
      { state: "connecting", stuck: "link" },
      // The server is there: only the text is awaited.
      { state: "connecting", linked: true },
      { state: "connecting", stuck: "text" },
    ]);
    pass(1_000);
    await join();
  });
});
