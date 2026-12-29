// A view that follows a document of the service and changes it over a network (#265): the real
// client and the real host, on a link and a clock of the test. Over real sockets: `sync-http.test.ts`.

import {
  createDocument,
  createSession,
  type Document,
  MAX_SYNC_MESSAGE_LENGTH,
  openDocument,
  SCHEMA_VERSION,
  serializeDocument,
  SYNC_PROTOCOLS,
  type SyncClient,
  type SyncClientOptions,
  type SyncOutcome,
  type SyncServerMessage,
  type SyncViewer,
} from "@opendesign/core";
import { type RunningMcpServer, startMcpServer } from "@opendesign/mcp";
import { type Agent, connectAgent } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { SaveOutcome, ServedDocument } from "../src/document.ts";
import { MAX_KEPT_CHANGES } from "../src/document.ts";
import { createDocumentService, type DocumentService } from "../src/document-service.ts";
import {
  createSyncHub,
  MAX_RECEIPTS,
  RESUME_MS,
  type SyncCaller,
  type SyncHub,
} from "../src/sync-hub.ts";
import {
  type Clock,
  connectView,
  createClock,
  createNetwork,
  type Network,
  settled,
} from "./sync-link.ts";

const AGENT = { kind: "agent", id: "a" } as const;
const PATH = "/designs/card.opendesign";

/** A page and an artboard with two texts: the same IDs each time. */
const DESIGN = (() => {
  const session = createSession({ document: createDocument(), sessionSuffix: "file" });
  const run = (name: string, input: unknown) => {
    const done = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!done.ok) throw new Error(done.message);
    return done.output as { pageId: string; nodeId: string };
  };
  const { pageId } = run("createPage", { name: "Page 1" });
  const { nodeId: board } = run("createArtboard", { pageId, name: "B", width: 90, height: 90 });
  const text = (value: string) =>
    run("createNode", { parent: board, type: "Text", tag: "p", text: value }).nodeId;
  const [title, note] = [text("Title"), text("Note")] as [string, string];
  return { text: session.serialize(), pageId, board, title, note };
})();
const { pageId, board, title, note } = DESIGN;

let clock: Clock;
let service: DocumentService;
let hub: SyncHub;
let network: Network;
let disk: string;
let saving: () => Promise<SaveOutcome>;
let clients: SyncClient[];

/** Another run of the host, on the same file. */
function startHost(): void {
  service = createDocumentService({ savesFirst: true, clock: () => clock.now });
  hub = createSyncHub({
    service,
    viewFile: async (path, options) => {
      if (path !== PATH) return { ok: false, reason: "read-failed", message: "No such file." };
      return { ok: true, view: service.view(service.at(path) ?? (await load()), options) };
    },
    features: ["write", "presence", "visibility"],
    timers: clock.timers,
  });
}

async function load(text = disk): Promise<ServedDocument> {
  const opened = openDocument(text);
  if (!opened.ok) throw new Error(opened.message);
  disk = text;
  const loaded = await service.load({
    path: PATH,
    document: opened.document,
    text,
    read: async () => ({ ok: true, text: disk }),
    async save(_path, _known, next) {
      const saved = await saving();
      if (saved.ok || saved.unknown === true) disk = next;
      return saved;
    },
  });
  if (loaded === null) throw new Error("It has changes that are not saved.");
  return loaded;
}

const there = () => {
  const document = service.at(PATH);
  if (document === undefined) throw new Error("The file is not open.");
  return document;
};

beforeEach(async () => {
  clock = createClock();
  disk = DESIGN.text;
  saving = async () => ({ ok: true });
  clients = [];
  startHost();
  network = createNetwork(hub, clock);
  service.open(await load());
});
afterEach(async () => {
  for (const client of clients) client.close();
  await service.end({ discard: true });
});

function connect(options: Partial<SyncClientOptions> = {}): SyncClient {
  const client = connectView(network, clock, { document: { path: PATH }, ...options });
  clients.push(client);
  return client;
}
async function joined(options: Partial<SyncClientOptions> = {}): Promise<SyncClient> {
  const client = connect(options);
  await clock.pass(100);
  expect(client.status).toEqual({ state: "live" });
  return client;
}

const setText = (nodeId: string, text: string) => ["setText", { nodeId, text }] as const;
const agentWrites = (nodeId: string, text: string) =>
  there().host.execute("setText", { nodeId, text }, AGENT);
const textIn = (document: Document | null, nodeId: string) => {
  const node = document?.nodes[nodeId];
  return node?.type === "Text" ? node.text : undefined;
};
/** The view holds, to the byte, what the host does. */
async function expectSame(client: SyncClient): Promise<void> {
  const host = await there().snapshot();
  expect(client.document && serializeDocument(client.document)).toBe(host?.text as string);
  expect(client.revision).toBe(host?.revision as number);
}
const messages = (direction: "toHost" | "toView", type: string) =>
  network.log.filter((entry) => entry.direction === direction && entry.message.type === type);

/** How the host answers these, sent as they are: its last word, and whether it closed. */
const answers = async (...sent: unknown[]) => {
  const got: Record<string, unknown>[] = [];
  let ended = false;
  const raw = hub.connect({
    send: (message) => got.push({ ...message }),
    close: () => (ended = true),
  });
  for (const message of sent) {
    raw.receive(typeof message === "string" ? message : JSON.stringify(message));
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await settled();
  }
  const answer = { last: got.at(-1)?.reason, ended };
  raw.closed();
  return answer;
};
/** What a view that says `hello` is told as it is refused. */
async function why(hello: object): Promise<unknown> {
  const got: Record<string, unknown>[] = [];
  const raw = hub.connect({ send: (message) => got.push({ ...message }), close() {} });
  raw.receive(JSON.stringify(hello));
  await settled();
  raw.closed();
  return got.at(-1)?.message;
}
const refused = (reason: string) => ({ last: reason, ended: true });

/** A view of its own, past the client, that sends what it is given. */
async function rawView() {
  const got: Record<string, unknown>[] = [];
  const raw = hub.connect({ send: (message) => got.push({ ...message }), close() {} });
  const hello = messages("toHost", "hello")[0]?.message;
  raw.receive(JSON.stringify(hello));
  await settled();
  raw.receive(JSON.stringify({ type: "take-over" }));
  const operation = async (n: number, text: string, base = 0, generation = 1) => {
    const input = { nodeId: note, text };
    const asked = { kind: "command", name: "setText", input };
    raw.receive(JSON.stringify({ type: "operation", generation, n, base, operation: asked }));
    await settled();
    return got.findLast(({ type }) => type === "result")?.outcome as SyncOutcome;
  };
  return { operation, closed: () => raw.closed() };
}

/** Saves wait from now on, until what is returned ends the last one. */
function holdSaves(): (saved: SaveOutcome) => void {
  let end: ((saved: SaveOutcome) => void) | null = null;
  saving = () => new Promise((resolve) => (end = resolve));
  return (saved) => end?.(saved);
}

describe("joining", () => {
  test("while an agent writes: the text, then every change after it, none missed nor made twice", async () => {
    // One write at each step of the connection, the text on its way included.
    let writes = 0;
    const revisions: number[] = [];
    const client = connect({ onChange: ({ revision }) => revisions.push(revision) });
    for (let step = 0; step < 40; step++) {
      // oxlint-disable-next-line no-await-in-loop -- a write at each step
      await Promise.all([agentWrites(title, `Write ${++writes}`), clock.pass(1)]);
    }
    await clock.pass(50);
    expect(textIn(client.document, title)).toBe("Write 40");
    await expectSame(client);
    // Some came with the text, the others one by one.
    expect(revisions.length).toBeGreaterThan(5);
    expect(revisions.length).toBeLessThan(40);
    expect(revisions).toEqual(revisions.map((_, i) => 40 - revisions.length + 1 + i));
    // None was asked for again.
    expect(messages("toHost", "hello")).toHaveLength(1);
  });

  test('a write made as the host begins to follow the document comes after "welcome"', async () => {
    await joined();
    const hello = messages("toHost", "hello")[0]?.message;
    const got: SyncServerMessage[] = [];
    const raw = hub.connect({ send: (message) => got.push(message), close() {} });
    raw.receive(JSON.stringify(hello));
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 40; i++) {
      writes.push(agentWrites(title, `Write ${i}`));
      // oxlint-disable-next-line no-await-in-loop -- between two steps of the host
      await Promise.resolve();
    }
    await Promise.all(writes);
    await settled();
    raw.closed();
    const sent = got.filter(({ type }) => type === "welcome" || type === "change");
    const [welcome, ...changes] = sent;
    if (welcome?.type !== "welcome") throw new Error("The first is not `welcome`.");
    expect(welcome.revision).toBeGreaterThan(0);
    expect(changes).toHaveLength(40 - welcome.revision);
    expect(changes.map((each) => each.type === "change" && each.change.revision)).toEqual(
      changes.map((_, i) => welcome.revision + 1 + i),
    );
  });

  test("a file the host cannot open, and a document it does not have, are refused for good", async () => {
    const [none, unknown] = [
      connect({ document: { path: "/none.opendesign" } }),
      connect({ document: { id: "nobody" } }),
    ];
    await clock.pass(100);
    expect(none.status).toMatchObject({ state: "failed", reason: "cannot-open" });
    expect(unknown.status).toMatchObject({ state: "failed", reason: "unknown-document" });
    expect(await none.execute(...setText(title, "Mine"))).toMatchObject({ reason: "unavailable" });
    const asked = messages("toHost", "hello").length;
    await clock.pass(60_000);
    expect(messages("toHost", "hello")).toHaveLength(asked);
  });

  test("a view that asks for nothing more only follows, whatever it sends", async () => {
    const client = await joined({ features: [] });
    expect(await client.execute(...setText(title, "Mine"))).toMatchObject({
      reason: "not-allowed",
    });
    // Straight to the host, past the client.
    const sent: Record<string, unknown>[] = [];
    const raw = hub.connect({ send: (message) => sent.push({ ...message }), close() {} });
    const hello = messages("toHost", "hello")[0]?.message;
    raw.receive(JSON.stringify(hello));
    await settled();
    const operation = { kind: "command", name: "setText", input: { nodeId: title, text: "Mine" } };
    raw.receive(JSON.stringify({ type: "operation", generation: 1, n: 1, base: 0, operation }));
    raw.receive(
      JSON.stringify({
        type: "operation",
        generation: 1,
        n: 2,
        base: 0,
        operation: { kind: "undo", over: null },
      }),
    );
    await settled();
    expect(sent.filter(({ type }) => type === "result")).toMatchObject([
      { n: 1, outcome: { reason: "not-allowed" } },
      { n: 2, outcome: { reason: "not-allowed" } },
    ]);
    raw.closed();
    expect(disk).toBe(DESIGN.text);
  });

  test("another version of the protocol or of the documents is refused, and so is a bad message", async () => {
    await joined();
    const hello = messages("toHost", "hello")[0]?.message ?? {};
    expect(await answers({ ...hello, protocols: [99], more: 1 })).toEqual(
      refused("unsupported-protocol"),
    );
    expect(await answers({ ...hello, schema: 999 })).toEqual(refused("unsupported-schema"));
    const newer = { protocols: [...SYNC_PROTOCOLS, 99] };
    expect((await answers({ ...hello, ...newer })).ended).toBe(false);
    expect(await answers({ ...hello, ...newer, schema: 1 })).toEqual(refused("unsupported-schema"));
    expect(await why({ ...hello, protocols: [99] })).toContain("the server is the older");
    expect(await why({ ...hello, protocols: [1] })).toContain("the view is the older");
    expect(await why({ ...hello, schema: 999 })).toContain("the server is the older");
    expect(await why({ ...hello, schema: 1 })).toContain("the view is the older");
    const bad = refused("invalid-message");
    expect(await answers("{")).toEqual(bad);
    expect(await answers({ ...hello, extra: 1 })).toEqual(bad);
    expect(await answers({ type: "beat" })).toEqual(bad);
    expect(await answers(hello, hello)).toEqual(bad);
    expect(await answers(hello, { type: "focus", focused: "hidden" })).toEqual(bad);
    expect(await answers(hello, { type: "selection", generation: 1, nodeIds: [1] })).toEqual(bad);
    // A message as long as allowed, then longer by one.
    const beat = '{"type":"beat"}'.padEnd(MAX_SYNC_MESSAGE_LENGTH);
    expect(await answers(hello, beat)).toEqual({ last: undefined, ended: false });
    expect(await answers(hello, `${beat} `)).toEqual(bad);
  });
});

describe("what a view asks", () => {
  test("is made once and answered once the view holds it, in either order", async () => {
    const client = await joined();
    for (const [first, text] of [
      ["result", "Answer first"],
      ["change", "Change first"],
    ] as const) {
      network.meddle = (_direction, sent) => {
        const { type } = JSON.parse(sent) as { type: string };
        return [
          {
            text: sent,
            late: type === "result" || type === "change" ? (type === first ? 0 : 50) : 0,
          },
        ];
      };
      let answer: SyncOutcome | null = null;
      void client.execute(...setText(title, text)).then((outcome) => (answer = outcome));
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await clock.pass(30);
      expect(answer).toBe(null);
      expect(client.pending).toBe(1);
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await clock.pass(60);
      expect(answer).toMatchObject({ ok: true, revision: client.revision });
      expect(textIn(client.document, title)).toBe(text);
    }
    expect(client.pending).toBe(0);
    await expectSame(client);
  });

  test("over a change it had not seen: made beside it, refused on the same thing, and kept", async () => {
    const client = await joined();
    // The agent's write is on its way to the view.
    await agentWrites(title, "Agent");
    const [other, same] = [
      client.execute(...setText(note, "Mine")),
      client.execute(...setText(title, "Mine")),
    ];
    const undo = client.undo();
    await clock.pass(50);
    expect(await other).toMatchObject({ ok: true });
    expect(await same).toMatchObject({ ok: false, reason: "conflict" });
    // It would have taken back the person's own note: not before they saw what else there is.
    expect(await undo).toMatchObject({ ok: false, reason: "stale" });
    expect(client.drafts).toMatchObject([
      {
        operation: { name: "setText", input: { nodeId: title, text: "Mine" } },
        refusal: { reason: "conflict" },
      },
    ]);
    client.discard(client.drafts[0]?.n ?? 0);
    expect(client.drafts).toEqual([]);

    // Seen, it is the person's to replace, and a quick series of undos is their own.
    const again = client.execute(...setText(title, "Mine"));
    const undone = [client.undo(), client.undo()];
    await clock.pass(50);
    expect(await again).toMatchObject({ ok: true });
    expect(await Promise.all(undone)).toMatchObject([{ ok: true, output: null }, { ok: true }]);
    expect(textIn(client.document, title)).toBe("Agent");
    expect(textIn(client.document, note)).toBe("Note");
    await expectSame(client);
  });

  test("over an undo whose effect it had not seen, on the same thing, is refused", async () => {
    const client = await joined();
    const first = client.execute(...setText(title, "One"));
    await clock.pass(50);
    expect(await first).toMatchObject({ ok: true });
    const asked = [
      client.undo(),
      client.execute(...setText(title, "Two")),
      client.execute(...setText(note, "Two")),
    ];
    await clock.pass(50);
    expect(await Promise.all(asked)).toMatchObject([
      { ok: true },
      { reason: "conflict" },
      { ok: true },
    ]);
    expect(textIn(client.document, title)).toBe("Title");
  });

  test("a node deleted meanwhile refuses what is asked of it or inside it", async () => {
    const client = await joined();
    await there().host.execute("deleteNodes", { nodeIds: [board] }, AGENT);
    const asked = client.execute("createNode", {
      parent: board,
      type: "Text",
      tag: "p",
      text: "Late",
    });
    await clock.pass(50);
    expect(await asked).toMatchObject({ ok: false, reason: "rejected", unknownIds: [board] });
    await expectSame(client);
  });

  test("a wrong command is refused with its reason, and one that changes nothing is made", async () => {
    const client = await joined();
    const asked = [
      client.execute("noSuchCommand", {}),
      client.execute("setText", undefined),
      client.execute(...setText("nobody", "x")),
      client.execute(...setText(title, "Title")),
      client.redo(),
    ];
    await clock.pass(50);
    expect(await Promise.all(asked)).toMatchObject([
      { reason: "unknown-command" },
      { reason: "invalid-input" },
      { reason: "rejected" },
      { ok: true, revision: null },
      { reason: "nothing-to-redo" },
    ]);
    expect(client.status.state).toBe("live");
  });

  test("a write that cannot be saved was never made; one that may be is uncertain", async () => {
    const client = await joined();
    saving = async () => ({ ok: false, message: "The disk is full." });
    const failed = client.execute(...setText(title, "Lost"));
    await clock.pass(50);
    expect(await failed).toMatchObject({ reason: "save-failed", message: "The disk is full." });
    saving = async () => ({ ok: false, message: "The disk went away.", unknown: true });
    const unknown = client.execute(...setText(title, "Perhaps"));
    await clock.pass(50);
    expect(await unknown).toMatchObject({ reason: "uncertain" });
    await expectSame(client);
  });
});

describe("an operation sent again", () => {
  test("gets its answer before its base is looked at; another under its number is refused", async () => {
    await joined();
    const view = await rawView();
    const first = await view.operation(1, "Mine");
    expect(first).toMatchObject({ ok: true, revision: 1 });
    // Asked now for the first time, it would be a conflict: someone wrote there since its base.
    await agentWrites(note, "Agent");
    expect(await view.operation(1, "Mine")).toEqual(first);
    expect(await view.operation(1, "Other")).toMatchObject({ reason: "operation-reused" });
    expect(await view.operation(1, "Mine", 1)).toMatchObject({ reason: "operation-reused" });
    expect(await view.operation(2, "Mine")).toMatchObject({ reason: "conflict" });
    // The number is the view's own.
    const other = await rawView();
    expect(await other.operation(1, "Theirs", 2)).toMatchObject({ ok: true, revision: 3 });
    // Its file read again: what it did is still known, and nothing new is done on the former one.
    await load(DESIGN.text);
    expect(await view.operation(1, "Mine")).toEqual(first);
    expect(await view.operation(3, "Late", 3)).toMatchObject({ reason: "expired-generation" });
    expect(textIn(readDisk(), note)).toBe("Note");
    view.closed();
    other.closed();
  });

  test("for the first time after a later one does not go over it", async () => {
    await joined();
    const view = await rawView();
    expect(await view.operation(2, "Second")).toMatchObject({ ok: true });
    expect(await view.operation(1, "First")).toMatchObject({ reason: "conflict" });
    expect(textIn(readDisk(), note)).toBe("Second");
    view.closed();
  });

  test("is uncertain once its answer is no longer kept", async () => {
    await joined();
    const view = await rawView();
    for (let n = 1; n <= MAX_RECEIPTS + 2; n++) {
      // oxlint-disable-next-line no-await-in-loop -- in order
      await view.operation(n, `Text ${n}`, n - 1);
    }
    expect(await view.operation(2, "Text 2", 1)).toMatchObject({ reason: "uncertain" });
    expect(await view.operation(3, "Text 3", 2)).toMatchObject({ ok: true, revision: 3 });
    view.closed();
  }, 60_000);
});

function readDisk(): Document {
  const opened = openDocument(disk);
  if (!opened.ok) throw new Error(opened.message);
  return opened.document;
}

describe("a link that is cut", () => {
  test("before the host heard, after it wrote, and before it answered: made once each time", async () => {
    const client = await joined();
    let lost: string | null = null;
    network.meddle = (_direction, text) =>
      lost !== null && (JSON.parse(text) as { type: string }).type === lost ? [] : [{ text }];
    for (const [i, type] of ["operation", "change", "result"].entries()) {
      lost = type;
      const asked = client.execute(...setText(title, `After ${type}`));
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await clock.pass(20);
      expect(client.pending).toBe(1);
      lost = null;
      network.cut();
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await clock.pass(1000);
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect(await asked).toMatchObject({ ok: true, revision: i + 1 });
      expect(textIn(client.document, title)).toBe(`After ${type}`);
    }
    await expectSame(client);
    expect(client.revision).toBe(3);
    // The document was read once: each time the changes missed were enough.
    expect(messages("toView", "welcome").map(({ message }) => message.resumed)).toEqual([
      false,
      true,
      true,
      true,
    ]);
  });

  test("while the write is being saved: the view that asks again gets the answer of the first", async () => {
    const client = await joined();
    const finish = holdSaves();
    const asked = client.execute(...setText(title, "Slow"));
    await clock.pass(20);
    network.cut();
    await clock.pass(600);
    expect(client.pending).toBe(1);
    finish({ ok: true });
    await clock.pass(600);
    expect(await asked).toMatchObject({ ok: true, revision: 1 });
    await expectSame(client);
  });

  test("what is made without it is asked at the next, over what others did meanwhile", async () => {
    const client = await joined();
    network.up = false;
    network.cut();
    await clock.pass(10);
    expect(client.status.state).toBe("connecting");
    const [beside, same] = [
      client.execute(...setText(note, "Offline")),
      client.execute(...setText(title, "Offline")),
    ];
    await agentWrites(title, "Agent");
    await clock.pass(5000);
    expect(client.pending).toBe(2);
    network.up = true;
    await clock.pass(15_000);
    expect(await beside).toMatchObject({ ok: true });
    expect(await same).toMatchObject({ reason: "conflict" });
    expect(client.drafts).toHaveLength(1);
    await expectSame(client);
  });

  test("for longer than changes are kept: the text is read again, and what was asked is kept", async () => {
    const resets: Document[] = [];
    const client = await joined({ onReset: (document) => resets.push(document) });
    network.up = false;
    network.cut();
    await clock.pass(10);
    const asked = client.execute(...setText(note, "Offline"));
    for (let i = 0; i <= MAX_KEPT_CHANGES; i++) {
      // oxlint-disable-next-line no-await-in-loop -- in order
      await agentWrites(title, `Write ${i}`);
    }
    network.up = true;
    await clock.pass(15_000);
    // Nobody can tell any more what they changed since it was made.
    expect(await asked).toMatchObject({ reason: "stale" });
    expect(client.drafts).toMatchObject([
      { operation: { input: { nodeId: note, text: "Offline" } } },
    ]);
    expect(resets).toHaveLength(2);
    expect(client.document).toBe(resets[1] as Document);
    await expectSame(client);
  }, 60_000);

  test("for longer than the view is known: what was sent is uncertain, what was not is asked", async () => {
    const client = await joined();
    network.meddle = (direction, text) => (direction === "toView" ? [] : [{ text }]);
    const sent = client.execute(...setText(title, "Sent"));
    await clock.pass(20);
    network.meddle = (_direction, text) => [{ text }];
    network.up = false;
    network.cut();
    await clock.pass(10);
    const unsent = client.execute(...setText(note, "Not sent"));
    await clock.pass(RESUME_MS + 1000);
    network.up = true;
    await clock.pass(15_000);
    expect(await sent).toMatchObject({ ok: false, reason: "uncertain" });
    expect(await unsent).toMatchObject({ ok: true });
    await expectSame(client);
    expect(textIn(client.document, title)).toBe("Sent");
  });

  test("an answer that never comes is asked again, on a link that seems fine", async () => {
    const client = await joined();
    network.meddle = (_direction, text) => (text.includes('"result"') ? [] : [{ text }]);
    const asked = client.execute(...setText(title, "Mine"));
    await clock.pass(20);
    network.meddle = (_direction, text) => [{ text }];
    await clock.pass(60_000);
    expect(await asked).toMatchObject({ ok: true, revision: 1 });
    expect(client.revision).toBe(1);
  });

  test("a dead link is noticed by both sides, though no socket says so", async () => {
    const client = await joined();
    expect(service.documents.active()).toBe(there());
    network.meddle = () => [];
    await clock.pass(31_000);
    // Its answers to `beat` stopped: the person no longer looks at anything.
    expect(service.documents.active()).toBe(null);
    network.meddle = (_direction, text) => [{ text }];
    await clock.pass(15_000);
    expect(client.status.state).toBe("live");
    expect(service.documents.active()).toBe(there());
  });
});

const rename = (n: number) => ({
  type: "operation",
  generation: 1,
  n,
  base: 0,
  operation: { kind: "command", name: "renamePage", input: { pageId, name: `N${n}` } },
});

describe("a caller", () => {
  type Said = SyncServerMessage[];
  /** A link of the test's own, for a caller the host verified. */
  function connectAs(caller: SyncCaller, resume: string | null = null) {
    const said: Said = [];
    let closed = false;
    let bytes = 0;
    const connection = hub.connect(
      {
        send: (message) => void said.push(message),
        close: () => void (closed = true),
        received: () => bytes,
      },
      caller,
    );
    const document = { id: there().documentId, path: null };
    const hello = {
      type: "hello",
      protocols: [2],
      schema: SCHEMA_VERSION,
      features: ["write", "presence"],
      environment: service.environmentId,
      document,
      resume: resume === null ? null : { view: resume, generation: 1, revision: 0 },
      focused: true,
      editing: true,
    };
    connection.receive(JSON.stringify(hello));
    const view = () => {
      const welcome = said.find(({ type }) => type === "welcome");
      return welcome?.type === "welcome" ? welcome : undefined;
    };
    return {
      said,
      view,
      connection,
      get closed() {
        return closed;
      },
      /** Part of a long message came. */
      came: (count: number) => void (bytes += count),
    };
  }
  test("has its views alone: no other takes one over, or reads through it", async () => {
    const ann = connectAs({ id: "ann", may: () => true });
    await clock.pass(1);
    const { view = "", document = "" } = ann.view() ?? {};
    const bob = connectAs({ id: "bob", may: () => true }, view);
    await clock.pass(1);
    expect(bob.view()).toMatchObject({ resumed: false });
    expect(bob.view()?.view).not.toBe(view);
    expect(ann.closed).toBe(false);
    const asked = { document, generation: 1, view };
    expect(hub.documentFor(asked, { id: "ann", may: () => true })).toMatchObject({ ok: true });
    for (const caller of [{ id: "bob", may: () => true }, undefined]) {
      expect(hub.documentFor(asked, caller)).toEqual({ ok: false, reason: "unknown-view" });
    }
    // Its own, it comes back to.
    const back = connectAs({ id: "ann", may: () => true }, view);
    await clock.pass(1);
    expect(back.view()).toMatchObject({ view, resumed: true });
  });

  test("whose access ends is told so once, and nothing of the document after", async () => {
    let allowed = true;
    const ann = connectAs({ id: "ann", may: () => allowed });
    await clock.pass(1);
    allowed = false;
    await there().host.execute("renamePage", { pageId, name: "Secret" }, AGENT);
    await clock.pass(20_000);
    expect(ann.closed).toBe(true);
    expect(ann.said.at(-1)).toMatchObject({ type: "refused", reason: "access-ended" });
    expect(ann.said.filter(({ type }) => type === "refused")).toHaveLength(1);
    expect(JSON.stringify(ann.said)).not.toContain("Secret");
    ann.connection.accessEnded();
    expect(ann.said.filter(({ type }) => type === "refused")).toHaveLength(1);
  });

  test("whose access ended and who then selects something is seen by no one", async () => {
    let allowed = true;
    const ann = connectAs({ id: "ann", may: () => allowed });
    await clock.pass(1);
    const bob = connectAs({ id: "bob", may: () => true });
    await clock.pass(1);
    allowed = false;
    const selection = { type: "selection", generation: 1, nodeIds: [board] };
    ann.connection.receive(JSON.stringify(selection));
    await clock.pass(1);
    expect(ann.closed).toBe(true);
    const last = bob.said.findLast(({ type }) => type === "presence");
    expect(last).toMatchObject({ views: [{ self: true }] });
  });

  test("may lose its right to write with the view open", async () => {
    let writes = true;
    const ann = connectAs({ id: "ann", may: (feature) => feature !== "write" || writes });
    await clock.pass(1);
    expect(ann.view()?.features).toEqual(["write", "presence"]);
    writes = false;
    ann.connection.receive(JSON.stringify(rename(1)));
    await clock.pass(1);
    expect(ann.said.at(-1)).toMatchObject({ type: "result", outcome: { reason: "not-allowed" } });
    expect(there().revision).toBe(0);
    const late = connectAs({ id: "ann", may: (feature) => feature !== "write" || writes });
    await clock.pass(1);
    expect(late.view()?.features).toEqual(["presence"]);
  });

  test("that sends something long for minutes is not taken for gone", async () => {
    const ann = connectAs({ id: "ann", may: () => true });
    await clock.pass(1);
    for (let i = 0; i < 20; i++) {
      ann.came(1000);
      // oxlint-disable-next-line no-await-in-loop -- in the order of the clock
      await clock.pass(15_000);
    }
    expect(ann.closed).toBe(false);
    ann.connection.receive(JSON.stringify(rename(1)));
    await clock.pass(1);
    expect(ann.said.at(-1)).toMatchObject({ type: "result", outcome: { ok: true } });
    await clock.pass(45_000);
    expect(ann.closed).toBe(true);
  });
});

describe("the host", () => {
  test("restarted, it finds the file again, and says what it cannot know", async () => {
    const client = await joined();
    // Written and saved, but its answer is lost with the host.
    network.meddle = (direction, text) => (direction === "toView" ? [] : [{ text }]);
    const sent = client.execute(...setText(title, "Sent"));
    await clock.pass(20);
    network.meddle = (_direction, text) => [{ text }];
    hub.stop();
    await service.end();
    network.up = false;
    network.cut();
    await clock.pass(10);
    expect(client.status.state).toBe("connecting");
    const unsent = client.execute(...setText(note, "Not sent"));
    const before = client.scope;
    startHost();
    network.hub = hub;
    network.up = true;
    await clock.pass(15_000);
    expect(client.status.state).toBe("live");
    expect(client.scope?.environment).not.toBe(before?.environment);
    expect(await sent).toMatchObject({ reason: "uncertain" });
    expect(await unsent).toMatchObject({ reason: "expired-generation" });
    expect(client.drafts).toHaveLength(2);
    // Neither was made again: the first is there, once.
    expect(textIn(client.document, title)).toBe("Sent");
    expect(textIn(client.document, note)).toBe("Note");
    await expectSame(client);
  });

  test("the file read again under a view: it moves to the new opening, with nothing of the former", async () => {
    const client = await joined();
    const done = client.execute(...setText(note, "Former"));
    await clock.pass(50);
    expect(await done).toMatchObject({ ok: true });
    // On its way when the file is read again.
    const late = client.execute(...setText(title, "Late"));
    await load(DESIGN.text.replace("Page 1", "Theirs"));
    await clock.pass(100);
    expect(await late).toMatchObject({ reason: "expired-generation" });
    expect(client.scope?.generation).toBe(2);
    expect(client.document?.pages[pageId]?.name).toBe("Theirs");
    await expectSame(client);
    const next = client.execute(...setText(title, "Next"));
    await clock.pass(50);
    expect(await next).toMatchObject({ ok: true, revision: 1 });
    await expectSame(client);
  });

  test("the document closed for everyone: the views end, once what they asked is answered", async () => {
    const client = await joined();
    const finish = holdSaves();
    const asked = client.execute(...setText(title, "Last"));
    await clock.pass(20);
    const closing = service.close(there());
    const tooLate = client.execute(...setText(note, "Too late"));
    await clock.pass(20);
    finish({ ok: true });
    expect(await closing).toBe(true);
    await clock.pass(50);
    expect(await asked).toMatchObject({ ok: true });
    expect(await tooLate).toMatchObject({ reason: "expired-generation" });
    expect(client.status).toEqual({ state: "closed" });
    await clock.pass(60_000);
    expect(service.at(PATH)).toBeUndefined();
  });
});

describe("views of one document", () => {
  let server: RunningMcpServer;
  let agent: Agent;
  beforeEach(async () => {
    const started = await startMcpServer({
      services: { documents: { ...service.documents, resolvePath: async (path) => path } },
      port: 0,
    });
    if (!started.ok) throw new Error(started.message);
    server = started;
    agent = await connectAgent(server.url, "a");
  });
  afterEach(async () => {
    await agent.close();
    await server.close();
  });
  const selection = async (args = {}) => {
    const { structuredContent } = await agent.call("get_selection", args);
    return structuredContent as {
      nodes: { id: string }[];
      viewed?: boolean;
      error?: { reason: string };
    };
  };

  test("each has its own selection; an agent is told that of the one looked at last", async () => {
    const seen: (readonly SyncViewer[])[] = [];
    const first = await joined({ onPresence: (views) => seen.push(views) });
    const second = await joined();
    first.select([title]);
    second.select([note, board]);
    await clock.pass(20);
    expect((await selection()).nodes.map(({ id }) => id)).toEqual([note, board]);
    expect(seen.at(-1)).toEqual([
      { view: 1, self: true, focused: true, nodeIds: [title] },
      { view: 2, self: false, focused: true, nodeIds: [note, board] },
    ]);
    first.focus(true);
    second.focus(false);
    await clock.pass(20);
    expect((await selection()).nodes.map(({ id }) => id)).toEqual([title]);
    expect(seen.at(-1)?.[1]).toMatchObject({ focused: false });

    // A view nobody looks at takes no other's place, nor does one that comes back.
    const behind = await joined({ focused: false });
    behind.select([board]);
    await clock.pass(20);
    expect((await selection()).nodes.map(({ id }) => id)).toEqual([title]);
    // A node deleted is selected no more.
    await there().host.execute("deleteNodes", { nodeIds: [title] }, AGENT);
    expect((await selection()).nodes).toEqual([]);
    first.close();
    await clock.pass(20);
    expect((await selection()).error?.reason).toBe("no-document-open");
    expect((await selection({ file: PATH })).nodes.map(({ id }) => id)).toEqual([note, board]);
  });

  test("visible views take priority over hidden pages, then the last selected tab wins", async () => {
    const features = ["presence", "visibility"] as const;
    const seen: (readonly SyncViewer[])[] = [];
    const first = await joined({ features, onPresence: (views) => seen.push(views) });
    const second = await joined({ features });
    first.select([title]);
    second.select([note]);
    const selected = async () => {
      await clock.pass(20);
      return (await selection()).nodes.map(({ id }) => id);
    };
    second.focus("hidden");
    expect(await selected()).toEqual([title]);
    expect(seen.at(-1)?.[1]?.focused).toBe(false);
    first.focus("hidden");
    expect(await selected()).toEqual([note]);
    network.cut();
    await clock.pass(1000);
    expect(await selected()).toEqual([note]);
    second.focus(false);
    expect(await selected()).toEqual([title]);
    first.focus(false);
    await clock.pass(20);
    expect((await selection()).error?.reason).toBe("no-document-open");
  });

  test("Home in one view leaves the other visible selection active", async () => {
    const first = await joined();
    const second = await joined();
    first.select([title]);
    second.select([note]);
    second.focus(false);
    await clock.pass(20);
    expect((await selection()).nodes.map(({ id }) => id)).toEqual([title]);
  });

  test("Home clears the active view while an explicit file retains its selection", async () => {
    const view = await joined();
    view.select([title]);
    view.focus(false);
    await clock.pass(20);
    expect((await selection()).error?.reason).toBe("no-document-open");
    expect((await selection({ file: PATH })).nodes.map(({ id }) => id)).toEqual([title]);
    view.focus(true);
    await clock.pass(20);
    expect((await selection()).nodes.map(({ id }) => id)).toEqual([title]);
  });

  test("the selection comes back with the link", async () => {
    const client = await joined();
    client.select([title]);
    await clock.pass(20);
    network.cut();
    await clock.pass(0);
    expect(await selection({ file: PATH })).toMatchObject({ nodes: [], viewed: false });
    await clock.pass(1000);
    expect((await selection()).nodes.map(({ id }) => id)).toEqual([title]);
  });

  test("with nobody there, get_selection says so, with or without a file", async () => {
    expect(await selection({ file: PATH })).toEqual({
      nodes: [],
      viewed: false,
      file: PATH,
    } as never);
    expect((await selection()).error?.reason).toBe("no-document-open");
    const client = await joined();
    expect(await selection()).toEqual({ nodes: [], file: PATH } as never);
    client.close();
    await clock.pass(20);
    expect((await selection({ file: PATH })).viewed).toBe(false);
  });
});

test("whatever the network does, every view ends with the host's document, each command made once", async () => {
  for (let seed = 1; seed <= 25; seed++) {
    let state = seed * 7919;
    const random = () => (state = (state * 48_271) % 2_147_483_647) / 2_147_483_647;
    const views = [connect(), connect()];
    // oxlint-disable-next-line no-await-in-loop -- one run after the other
    await clock.pass(100);
    network.meddle = (_direction, text) => {
      const roll = random();
      // Few of them are sent: lost as rarely as the rest, none would be.
      if (roll < (text.includes('"reopened"') ? 0.5 : 0.03)) return [];
      // The first message of a socket is what opens it: a second one is no repetition.
      const repeats = roll < 0.1 && !text.includes('"hello"');
      if (repeats) return [{ text }, { text, late: random() * 40 }];
      return [{ text, late: roll < 0.4 ? random() * 60 : 0 }];
    };
    const created: { name: string; outcome: Promise<SyncOutcome> }[] = [];
    for (let step = 0; step < 60; step++) {
      const view = views[step % 2] as SyncClient;
      const roll = random();
      if (roll < 0.35) {
        const name = `${seed}-${step}`;
        created.push({ name, outcome: view.execute("createPage", { name }) });
      } else if (roll < 0.5) void view.execute(...setText(title, `View ${seed}-${step}`));
      else if (roll < 0.55) void view.undo();
      else if (roll < 0.6) view.takeOver();
      else if (roll < 0.75) void agentWrites(random() < 0.5 ? title : note, `Agent ${step}`);
      else if (roll < 0.8) network.cut();
      // The file is read again.
      // oxlint-disable-next-line no-await-in-loop -- one step after the other
      else if (roll < 0.83) await load();
      // oxlint-disable-next-line no-await-in-loop -- one step after the other
      await clock.pass(random() * 30);
    }
    network.meddle = (_direction, text) => [{ text }];
    // oxlint-disable-next-line no-await-in-loop -- one run after the other
    await clock.pass(120_000);
    for (const view of views) {
      expect(view.status.state).toBe("live");
      expect(view.pending).toBe(0);
      // oxlint-disable-next-line no-await-in-loop -- one run after the other
      await expectSame(view);
    }
    const names = Object.values(readDisk().pages).map((page) => page.name);
    for (const { name, outcome } of created) {
      const times = names.filter((each) => each === name).length;
      expect(times).toBeLessThanOrEqual(1);
      // oxlint-disable-next-line no-await-in-loop -- settled already
      if (!(await outcome).ok) expect(times).toBe(0);
    }
    for (const view of views) view.close();
    // oxlint-disable-next-line no-await-in-loop -- one run after the other
    await clock.pass(100);
  }
}, 60_000);
