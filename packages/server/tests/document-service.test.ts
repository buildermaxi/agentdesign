// One document, one queue and one session, whoever has it open (#262), driven as its clients do:
// agents over the real MCP server, a person through `human` and views. The trace every host must
// give is in `host-trace.test.ts`, files on disk in `serve.test.ts`.

import {
  applyPatches,
  createDocument,
  createSession,
  type Document,
  getPages,
  type JsonValue,
  openDocument,
  serializeDocument,
} from "@opendesign/core";
import {
  type AssetStore,
  createMemoryAssetStore,
  type RunningMcpServer,
  startMcpServer,
} from "@opendesign/mcp";
import {
  type Agent,
  connectAgent,
  connectAgentOver,
  type ToolResult,
} from "@opendesign/mcp/testing";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { WriteResult } from "../src/atomic-write.ts";
import type { DocumentChange, DocumentFollower, ServedDocument } from "../src/document.ts";
import {
  createDocumentService,
  type DocumentService,
  type DocumentServiceOptions,
  MAX_CACHED_DOCUMENTS,
} from "../src/document-service.ts";

const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

/** A page, an artboard with a text, and a person's comment on it: the same IDs in each copy. */
const DESIGN = (() => {
  const session = createSession({ document: createDocument(), sessionSuffix: "file" });
  const run = (name: string, input: unknown) => {
    const done = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!done.ok) throw new Error(done.message);
    return done.output as Record<string, string>;
  };
  const { pageId } = run("createPage", { name: "Page 1" });
  const { nodeId: board } = run("createArtboard", { pageId, name: "B", width: 90, height: 90 });
  const { nodeId: title } = run("createNode", {
    parent: board,
    type: "Text",
    tag: "p",
    text: "Title",
  });
  const { commentId } = run("addComment", { nodeId: board, text: "Bigger." });
  return { text: session.serialize(), pageId, board, title, commentId } as Record<
    "text" | "pageId" | "board" | "title" | "commentId",
    string
  >;
})();
const { pageId, board, title, commentId } = DESIGN;

/** What a save waits for, and what it answers. */
let saving: (path: string) => Promise<WriteResult>;
let disk: Map<string, string>;
let service: DocumentService;
let server: RunningMcpServer;
let assets: AssetStore;
let agents: Agent[];

async function start(options: DocumentServiceOptions): Promise<void> {
  service = createDocumentService(options);
  const started = await startMcpServer({
    services: {
      documents: { ...service.documents, resolvePath: async (path) => path },
      transactions: service.transactions,
      assets: { add: (...args) => assets.add(...args), has: (hash) => assets.has(hash) },
    },
    port: 0,
  });
  if (!started.ok) throw new Error(started.message);
  server = started;
}

beforeEach(async () => {
  saving = async () => ({ ok: true });
  disk = new Map();
  agents = [];
  assets = createMemoryAssetStore().store;
  await start({ savesFirst: true });
});
afterEach(async () => {
  await Promise.all(agents.map((each) => each.close()));
  await service.end();
  await server.close();
});

async function agent(name: string, connect = connectAgent) {
  const connected = await connect(server.url, name);
  agents.push(connected);
  const call = async (tool: string, args: Record<string, unknown> = {}) =>
    output(await connected.call(tool, args));
  const refused = async (tool: string, args: Record<string, unknown> = {}) => {
    const result = await connected.call(tool, args);
    expect(result.isError).toBe(true);
    return (result.structuredContent as { error: Record<string, unknown> }).error;
  };
  return { call, refused };
}
function output(result: ToolResult): Record<string, unknown> {
  if (result.isError === true) throw new Error(JSON.stringify(result.structuredContent));
  return result.structuredContent ?? {};
}

/** Loads the file at `path` as a host does: again, in place of the document that is there. */
async function load(path: string, text = DESIGN.text): Promise<ServedDocument> {
  const document = await read(path, text);
  if (document === null) throw new Error(`${path} has changes that are not saved.`);
  return document;
}
function read(path: string, text: string): Promise<ServedDocument | null> {
  const parsed = openDocument(text);
  if (!parsed.ok) throw new Error(parsed.message);
  disk.set(path, text);
  return service.load({
    path,
    document: parsed.document,
    text,
    read: async (at) => ({ ok: true, text: disk.get(at) ?? "" }),
    async save(at, _known, next) {
      const saved = await saving(at);
      if (saved.ok) disk.set(at, next);
      return saved;
    },
  });
}
async function opened(path: string, text?: string): Promise<ServedDocument> {
  const document = await load(path, text);
  service.open(document);
  return document;
}

async function textOf(document: ServedDocument): Promise<string> {
  const now = await document.follow({ changed() {}, ended() {} });
  now?.stop();
  if (now === null) throw new Error("It is closed.");
  return now.text;
}
const titleIn = (text: string) =>
  ((JSON.parse(text) as Document).nodes[title] as { text?: string }).text;
const pagesIn = (text: string) => {
  const document = JSON.parse(text) as Document;
  return getPages(document).map((id) => document.pages[id]?.name);
};

/** A promise and what ends it. */
function gate<T>() {
  const { promise: passed, resolve: open } = Promise.withResolvers<T>();
  return { passed, open };
}

/** Saves wait from now on, those of `path` alone if given: `begun` once one does, until `end`. */
function holdSaves(path?: string) {
  const begun = gate<void>();
  const held = gate<WriteResult>();
  saving = async (at) => {
    if (path !== undefined && at !== path) return { ok: true };
    begun.open();
    return held.passed;
  };
  return { begun: begun.passed, end: held.open };
}

describe("open and cached documents", () => {
  test("a document whose last view closed is reached by its file only, with its history", async () => {
    const mine = await opened("/mine");
    const seen = await load("/seen");
    const view = service.view(seen);
    const { call, refused } = await agent("a");
    expect(await refused("get_tree")).toMatchObject({ reason: "file-required" });
    // The copy keeps the IDs: they say nothing of which one is meant.
    expect(await refused("set_text", { nodeId: title, text: "Whose?" })).toMatchObject({
      reason: "file-required",
      files: ["/mine", "/seen"],
    });
    await seen.human.execute("renamePage", { pageId, name: "By hand" });

    view.close();
    expect(view.document).toBe(null);
    expect(service.documents.list()).toEqual([mine]);
    expect(service.documents.cached?.()).toEqual([seen]);
    await call("set_text", { nodeId: title, text: "Mine" });
    expect(titleIn(await textOf(mine))).toBe("Mine");
    expect(titleIn(await textOf(seen))).toBe("Title");

    // Looked at again, it is the same opening: what was done can be undone.
    const again = service.view(seen);
    expect(service.at("/seen")).toBe(seen);
    expect(await seen.human.undo()).toEqual({ ok: true });
    expect(pagesIn(await textOf(seen))).toEqual(["Page 1"]);
    again.close();

    // An agent that works in it has it open from then on: no other call may mean it unsaid.
    await call("create_page", { name: "By its file", file: "/seen" });
    expect(service.documents.list()).toEqual([mine, seen]);
    expect(await refused("get_tree")).toMatchObject({ reason: "file-required" });
  });

  test("looking for the document that holds an ID opens none", async () => {
    await opened("/one");
    await opened("/two");
    const cached = await load("/cached");
    const { refused, call } = await agent("a");
    await refused("get_node", { nodeId: title });
    await call("finish_working_on_nodes");
    expect(service.documents.cached?.()).toEqual([cached]);
  });

  test("the cached document left first goes when there are too many, never one in use", async () => {
    const kept = await opened("/kept");
    const documents: ServedDocument[] = [];
    for (let i = 0; i <= MAX_CACHED_DOCUMENTS; i++) {
      // oxlint-disable-next-line no-await-in-loop -- in this order
      const document = await load(`/${i}`);
      documents.push(document);
      service.view(document).close();
    }
    expect(service.at("/0")).toBeUndefined();
    expect(service.at("/1")).toBe(documents[1] as ServedDocument);
    expect(service.at("/kept")).toBe(kept);
    expect(service.documents.cached?.()).toHaveLength(MAX_CACHED_DOCUMENTS);
    expect(await (documents[0] as ServedDocument).host.read()).toMatchObject({
      reason: "document-changed",
    });
  });

  test("cached documents that were busy when they were left go once they are not", async () => {
    const slow = holdSaves();
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < MAX_CACHED_DOCUMENTS + 3; i++) {
      // oxlint-disable-next-line no-await-in-loop -- in this order
      const document = await load(`/${i}`);
      const view = service.view(document);
      writes.push(document.human.execute("createPage", { name: "New" }));
      view.close();
    }
    expect(service.documents.cached?.()).toHaveLength(MAX_CACHED_DOCUMENTS + 3);
    slow.end({ ok: true });
    await Promise.all(writes);
    await Bun.sleep(20);
    expect(service.documents.cached?.().map(({ path }) => path)).toEqual(
      Array.from({ length: MAX_CACHED_DOCUMENTS }, (_, i) => `/${i + 3}`),
    );
  });

  test("a call refused because its document was read again does not open the new one", async () => {
    const before = await load("/a");
    const view = service.view(before);
    const now = await load("/a");
    view.close();
    expect(await before.host.read()).toMatchObject({ reason: "document-changed" });
    expect(await now.host.read({ document: before.token })).toMatchObject({
      reason: "document-changed",
    });
    expect(service.documents.cached?.()).toEqual([now]);
  });

  test("the active document is that of the view looked at last", async () => {
    const [a, b] = [await load("/a"), await load("/b")];
    const [first, second] = [service.view(a), service.view(b)];
    expect(service.documents.active()).toBe(b);
    first.focus();
    expect(service.documents.active()).toBe(a);
    first.close();
    expect(service.documents.active()).toBe(b);
    second.close();
    expect(service.documents.active()).toBe(null);
  });

  test("a view of a window covered never wins over one that is looked at", async () => {
    const [a, b] = [await load("/a"), await load("/b")];
    const [mine, theirs] = [service.view(a), service.view(b)];
    // The last one looked at, then covered: the other is really in sight.
    theirs.focus("hidden");
    expect(service.documents.active()).toBe(a);
    // Both covered: the last one looked at.
    mine.focus("hidden");
    expect(service.documents.active()).toBe(b);
    mine.focus();
    expect(service.documents.active()).toBe(a);
    // The person of one went Home.
    mine.focus(false);
    expect(service.documents.active()).toBe(b);
  });

  test("a renamed document keeps its ID and its former path, and no other takes it", async () => {
    const document = await opened("/old");
    const { documentId, generation, environmentId } = document;
    const { call } = await agent("a");
    const steps: string[] = [];
    const begun = gate<void>();
    saving = async (path) => {
      steps.push(`save ${path}`);
      begun.open();
      return { ok: true };
    };
    const before = call("create_page", { name: "Before", file: "/old" });
    await begun.passed;
    const moved = document.move("/new", async () => {
      steps.push("move");
      // The file is there already: whoever opens it finds this document.
      expect(service.at("/new")).toBe(document);
      return { ok: true };
    });
    const after = call("create_page", { name: "After", file: "/old" });
    await Promise.all([before, moved, after]);
    expect(steps).toEqual(["save /old", "move", "save /new"]);
    expect(service.at("/old")).toBeUndefined();
    expect(["/old", "/new", "/x"].map((path) => service.taker(path)?.how)).toEqual([
      "former",
      "here",
      undefined,
    ]);
    expect(document).toMatchObject({ path: "/new", documentId, generation, environmentId });

    // Back under its first name, or where a move failed: nothing is left of the way.
    await document.move("/old", async () => ({ ok: true }));
    expect(document).toMatchObject({ path: "/old", formerPaths: ["/new"] });
    await document.move("/else", async () => ({ ok: false, message: "No." }));
    expect(document.path).toBe("/old");
    expect(service.at("/else")).toBeUndefined();
  });
});

describe("closing and replacing", () => {
  test("closing the last view leaves a transaction, a wait and a claim as they are", async () => {
    const document = await load("/a");
    const view = service.view(document);
    const { call } = await agent("a");
    const other = await agent("b");
    const { transactionId } = await call("begin_transaction");
    await call("set_text", { nodeId: title, text: "Staged", transactionId });
    await call("claim_comment", { commentId });
    const { cursor } = await other.call("wait_for_changes", { timeoutMs: 0, authors: "all" });
    const waiting = other.call("wait_for_changes", { since: cursor, authors: "all" });

    view.close();
    expect(await call("get_node", { nodeId: title, transactionId })).toMatchObject({
      node: { text: "Staged" },
    });
    await call("commit_transaction", { transactionId });
    expect(titleIn(await textOf(document))).toBe("Staged");
    expect((await waiting).changes).toHaveLength(1);
    expect((await call("get_comments")).comments).toMatchObject([{ claimedBy: "a" }]);
  });

  test("a document read again is a new opening of the same one: the former takes no write", async () => {
    const before = await opened("/a");
    const view = service.view(before);
    const { call, refused } = await agent("a");
    const { transactionId } = await call("begin_transaction");
    await call("set_text", { nodeId: title, text: "Old", transactionId });
    const ended: string[] = [];
    await before.follow({
      changed: () => ended.push("changed"),
      // The new one is there already.
      ended: () => ended.push(service.at("/a") === before ? "before" : "after"),
    });
    const theirs = DESIGN.text.replace("Page 1", "Theirs");
    const now = await load("/a", theirs);

    expect(ended).toEqual(["after"]);
    expect(now.documentId).toBe(before.documentId);
    expect(now.generation).toBe(before.generation + 1);
    expect(now.token).not.toBe(before.token);
    expect(view.document).toBe(now);
    expect(service.documents.list()).toEqual([now]);
    expect(await refused("commit_transaction", { transactionId })).toMatchObject({
      reason: "transaction-ended",
      ended: "document-closed",
    });
    const late = { pageId, name: "Late" };
    for (const result of [
      before.host.execute("renamePage", late, { kind: "agent", id: "a" }),
      before.human.execute("renamePage", late),
      before.human.undo(),
      now.host.execute("renamePage", late, { kind: "agent", id: "a" }, { document: before.token }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, as they were asked
      expect(await result).toMatchObject({ ok: false, reason: "document-changed" });
    }
    expect(await textOf(now)).toBe(theirs);
    expect(disk.get("/a")).toBe(theirs);
  });

  test("an image that arrives after the document was replaced is put in neither", async () => {
    const before = await opened("/a");
    const { store } = createMemoryAssetStore();
    const asked = gate<void>();
    const arrived = gate<void>();
    assets = {
      ...store,
      async add(...args) {
        asked.open();
        await arrived.passed;
        return store.add(...args);
      },
    };
    const { refused } = await agent("a");
    const html = `<img src="${PIXEL}" alt="Late">`;
    const inserting = refused("insert_html", { parent: board, html });
    await asked.passed;
    const now = await load("/a");
    const other = await opened("/b");
    arrived.open();
    expect(await inserting).toMatchObject({ reason: "document-changed" });
    expect(await textOf(now)).toBe(DESIGN.text);
    expect(await textOf(other)).toBe(DESIGN.text);
    expect((await before.host.read()).ok).toBe(false);
  });

  test("a document changed since the disk was looked at is not read again over it", async () => {
    await service.end();
    await server.close();
    await start({ savesFirst: false });
    const document = await opened("/a");
    const view = service.view(document);
    disk.set("/a", DESIGN.text.replace("Page 1", "Theirs"));
    const theirs = await document.changedOnDisk();
    const writing = document.human.execute("createPage", { name: "Ours" });
    expect(await read("/a", theirs ?? "")).toBe(null);
    expect((await writing).ok).toBe(true);
    expect(service.at("/a")).toBe(document);
    expect(view.document).toBe(document);
    expect(pagesIn(await textOf(document))).toEqual(["Page 1", "Ours"]);
  });

  test("ending saves everything it answered, and keeps what it cannot save", async () => {
    await service.end();
    await server.close();
    await start({ savesFirst: false });
    const [a, b] = [await opened("/a"), await opened("/b")];
    for (const document of [a, b]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await document.human.execute("createPage", { name: "Kept" });
    }
    const slow = holdSaves("/a");
    const ending = service.end();
    await slow.begun;
    const late = a.human.execute("createPage", { name: "Late" });
    slow.end({ ok: false, message: "The disk is full." });
    expect(await ending).toEqual([a]);
    expect(service.documents.list()).toEqual([a]);
    expect(pagesIn(disk.get("/b") as string)).toEqual(["Page 1", "Kept"]);
    // It goes on, so what is asked of it counts.
    expect((await late).ok).toBe(true);

    const again = holdSaves("/a");
    const endingAgain = service.end();
    await again.begun;
    const refused = a.human.execute("createPage", { name: "Too late" });
    again.end({ ok: true });
    expect(await endingAgain).toEqual([]);
    expect(await refused).toMatchObject({ ok: false, reason: "document-changed" });
    expect(pagesIn(disk.get("/a") as string)).toEqual(["Page 1", "Kept", "Late"]);
  });

  test("ending discards what cannot be saved only when asked to", async () => {
    await service.end();
    await server.close();
    await start({ savesFirst: false });
    const document = await opened("/a");
    await document.human.execute("createPage", { name: "Lost" });
    saving = async () => ({ ok: false, message: "The disk is full." });
    expect(await service.end()).toEqual([document]);
    expect(await service.end({ discard: true })).toEqual([]);
    expect(service.at("/a")).toBeUndefined();
  });

  test("a document whose changes cannot be saved closes only when they are discarded", async () => {
    await service.end();
    await server.close();
    await start({ savesFirst: false });
    const document = await opened("/a");
    const view = service.view(document);
    const { call } = await agent("a");
    await call("create_page", { name: "Unsaved" });
    expect((await document.file())?.lastSave).toBe(null);
    saving = async () => ({ ok: false, message: "The disk is full." });
    expect(await service.close(document)).toBe(false);
    expect((await document.file())?.lastSave).toEqual({ ok: false, message: "The disk is full." });
    expect(view.document).toBe(document);
    await call("create_page", { name: "Still there" });
    // Read again from the disk, both would be lost without a word.
    disk.set("/a", DESIGN.text.replace("Page 1", "Theirs"));
    expect(await document.changedOnDisk()).toBe(null);

    expect(await service.close(document, { discard: true })).toBe(true);
    expect(view.document).toBe(null);
    expect(service.at("/a")).toBeUndefined();
    expect(service.taker("/a")).toBeUndefined();
  });
});

/** An agent with a block staged on the title. */
async function staged() {
  const document = await opened("/a");
  const a = await agent("a");
  const { transactionId } = await a.call("begin_transaction");
  await a.call("set_text", { nodeId: title, text: "Staged", transactionId });
  return { ...a, document, transaction: { transactionId } };
}

describe("transactions", () => {
  test("a commit asked again, at once or later, makes one change", async () => {
    const { call, document, transaction } = await staged();
    const changes: DocumentChange[] = [];
    await document.follow({ changed: (change) => changes.push(change), ended() {} });
    const slow = holdSaves();
    const first = call("commit_transaction", transaction);
    await slow.begun;
    const second = await agent("a").then((twin) => twin.refused("commit_transaction", transaction));
    expect(second).toMatchObject({ reason: "busy" });
    slow.end({ ok: true });
    expect(await first).toMatchObject({ alreadyCommitted: false });
    expect(await call("commit_transaction", transaction)).toMatchObject({ alreadyCommitted: true });
    expect(changes.map(({ revision, author }) => [revision, author])).toEqual([
      [1, { kind: "agent", id: "a" }],
    ]);
    expect(await document.human.undo()).toEqual({ ok: true });
    expect(await textOf(document)).toBe(DESIGN.text);
    // Undone since, it still was committed: asked again, it does not come back.
    expect(await call("commit_transaction", transaction)).toMatchObject({ alreadyCommitted: true });
    expect(await textOf(document)).toBe(DESIGN.text);
  });

  test("a concurrent change refuses the commit, until it is undone", async () => {
    const { call, refused, document, transaction } = await staged();
    const other = await agent("b");
    const { pageId: added } = await other.call("create_page", { name: "Meanwhile" });
    expect(await refused("commit_transaction", transaction)).toMatchObject({
      reason: "changed-since-begin",
      changes: { pages: { added: [added] } },
    });
    expect(await call("get_node", { nodeId: title, ...transaction })).toMatchObject({
      node: { text: "Staged" },
    });
    await other.call("undo_my_changes");
    expect(await call("commit_transaction", transaction)).toMatchObject({
      alreadyCommitted: false,
    });
    expect(titleIn(await textOf(document))).toBe("Staged");
    expect(pagesIn(await textOf(document))).toEqual(["Page 1"]);
  });
});

/** A copy kept by the patches alone, as a view keeps one. */
async function copyOf(document: ServedDocument) {
  const changes: DocumentChange[] = [];
  let copy: Document | null = null;
  const apply = ({ patches }: DocumentChange) => {
    expect(applyPatches(copy as unknown as JsonValue, patches).ok).toBe(true);
  };
  const follower: DocumentFollower = {
    changed(change) {
      // Never before the snapshot it comes after.
      expect(copy).not.toBe(null);
      changes.push(change);
      apply(change);
    },
    ended() {},
  };
  const started = document.follow(follower).then((snapshot) => {
    copy = JSON.parse(snapshot?.text ?? "") as Document;
    return snapshot;
  });
  const snapshot = await started;
  return { changes, snapshot, text: () => serializeDocument(copy as unknown as Document) };
}

describe("the changes a view follows", () => {
  test("are its patches, whole and in order, apart from what agents wait for", async () => {
    const document = await opened("/a");
    const { call } = await agent("a");
    const observer = await agent("observer");
    const { cursor } = await observer.call("wait_for_changes", { timeoutMs: 0, authors: "all" });
    const early = await copyOf(document);
    expect(early.snapshot).toMatchObject({ revision: 0, text: DESIGN.text });
    await call("claim_comment", { commentId });
    await Promise.all([
      call("create_page", { name: "One" }),
      document.human.execute("setText", { nodeId: title, text: "By hand" }),
      call("resolve_comment", { commentId }),
    ]);
    const late = await copyOf(document);
    await document.human.undo();
    await document.human.redo();
    await call("undo_my_changes");
    // Nothing done, nothing told.
    await call("undo_my_changes");

    const now = await textOf(document);
    expect(early.text()).toBe(now);
    expect(late.text()).toBe(now);
    expect(early.changes.map(({ revision }) => revision)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(late.changes.map(({ revision }) => revision)).toEqual([4, 5, 6]);
    expect(early.changes.filter(({ author }) => author.kind === "human")).toHaveLength(3);
    const told = await observer.call("wait_for_changes", {
      since: cursor,
      timeoutMs: 0,
      authors: "all",
    });
    // One more: the claim. And no patch in any.
    expect(told.changes).toHaveLength(7);
    expect(JSON.stringify(told)).not.toContain("patches");
  });

  test("start whole, during a save too: a change not accepted yet is told, or never was", async () => {
    const document = await opened("/a");
    const { call, refused } = await agent("a");
    for (const accepted of [true, false]) {
      const slow = holdSaves();
      const name = `Accepted: ${accepted}`;
      const writing = (accepted ? call : refused)("create_page", { name });
      // oxlint-disable-next-line no-await-in-loop -- one write after the other
      await slow.begun;
      const copying = copyOf(document);
      slow.end(accepted ? { ok: true } : { ok: false, message: "No." });
      // oxlint-disable-next-line no-await-in-loop -- as above
      const [copy] = await Promise.all([copying, writing]);
      expect(copy.changes).toEqual([]);
      expect(copy.snapshot?.revision).toBe(1);
      expect(pagesIn(copy.text())).toEqual(["Page 1", "Accepted: true"]);
    }
  });
});

describe("a write that cannot be saved", () => {
  test("is told to nobody, and leaves what can be undone and redone as it was", async () => {
    const document = await opened("/a");
    const { call, refused } = await agent("a");
    await call("claim_comment", { commentId });
    await document.human.execute("createPage", { name: "Undone" });
    await document.human.undo();
    const changes: DocumentChange[] = [];
    await document.follow({ changed: (change) => changes.push(change), ended() {} });

    saving = async () => ({ ok: false, message: "The disk is full." });
    const before = await textOf(document);
    expect(await refused("create_page", { name: "Lost" })).toMatchObject({ reason: "save-failed" });
    expect(await refused("resolve_comment", { commentId })).toMatchObject({
      reason: "save-failed",
    });
    expect(await document.human.redo()).toMatchObject({ reason: "save-failed" });
    expect(await textOf(document)).toBe(before);
    expect(changes).toEqual([]);
    expect((await call("get_comments")).comments).toMatchObject([{ claimedBy: "a" }]);

    saving = async () => ({ ok: true });
    // Redo brings back what the person undid, never the agent's write that was refused.
    expect(await document.human.redo()).toEqual({ ok: true });
    expect(pagesIn(await textOf(document))).toEqual(["Page 1", "Undone"]);
    expect(await document.human.redo()).toMatchObject({ reason: "nothing-to-redo" });
  });
});

const names = (who: string) => Array.from({ length: 5 }, (_, i) => `${who} ${i}`);

/** An agent whose client starts the stdio relay (`bun run mcp`), one JSON message a line. */
function connectStdioAgent(url: string, name: string): Promise<Agent> {
  const relay = join(import.meta.dir, "../../mcp/src/stdio-main.ts");
  const child = Bun.spawn([process.execPath, relay, "--url", url], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });
  const transport: Parameters<typeof connectAgentOver>[0] = {
    async start() {
      void (async () => {
        let text = "";
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) {
          const lines = (text + decoder.decode(chunk, { stream: true })).split("\n");
          text = lines.pop() ?? "";
          for (const line of lines) transport.onmessage?.(JSON.parse(line));
        }
        transport.onclose?.();
      })();
    },
    async send(message) {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      await child.stdin.flush();
    },
    async close() {
      await child.stdin.end();
      await child.exited;
    },
  };
  return connectAgentOver(transport, name);
}

describe("a person and two agents at once", () => {
  test("keep their own work and undo it, over HTTP and stdio", async () => {
    const document = await opened("/a");
    const http = await agent("over-http");
    const stdio = await agent("over-stdio", connectStdioAgent);
    await Promise.all([
      ...names("http").map((name) => http.call("create_page", { name })),
      ...names("stdio").map((name) => stdio.call("create_page", { name })),
      ...names("human").map((name) => document.human.execute("createPage", { name })),
    ]);
    const all = [...names("http"), ...names("stdio"), ...names("human"), "Page 1"];
    expect(pagesIn(await textOf(document)).toSorted()).toEqual(all.toSorted());
    expect(await textOf(document)).toBe(disk.get("/a") as string);
    expect(await stdio.call("undo_my_changes")).toMatchObject({ entries: 5 });
    expect(pagesIn(await textOf(document)).toSorted()).toEqual(
      all.filter((name) => !name.startsWith("stdio")).toSorted(),
    );
    const { transactionId } = await http.call("begin_transaction");
    await http.call("create_page", { name: "In a block", transactionId });
    expect(await stdio.refused("commit_transaction", { transactionId })).toMatchObject({
      reason: "unknown-transaction",
    });
    await http.call("commit_transaction", { transactionId });
    expect(pagesIn(await textOf(document))).toContain("In a block");
  }, 60_000);

  test("a slow save holds no call that says only an ID of another document", async () => {
    const slow = await opened("/slow");
    await opened("/free", DESIGN.text.replaceAll("-file", "-free"));
    const { call, refused } = await agent("a");
    const theirs = title.replace("-file", "-free");
    const held = holdSaves("/slow");
    const deleting = slow.human.execute("deleteNodes", { nodeIds: [title] });
    await held.begun;
    // This would hang.
    await call("set_text", { nodeId: theirs, text: "Free" });
    // The deletion may still be taken back: the ID is as much that document's as before.
    expect(await slow.host.holds([title, theirs])).toEqual({ ok: true, ids: [title] });
    held.end({ ok: true });
    expect((await deleting).ok).toBe(true);
    expect(await slow.host.holds([title])).toEqual({ ok: true, ids: [] });
    expect(await refused("get_node", { nodeId: title })).toMatchObject({
      reason: "file-required",
    });
  }, 10_000);

  test("a document being saved holds its IDs, not the words of its file", async () => {
    // Another program may write an ID with an escape: it is the same one.
    const copy = await opened(
      "/copy",
      DESIGN.text.replaceAll(
        `"${title}"`,
        `"\\u00${title.charCodeAt(0).toString(16)}${title.slice(1)}"`,
      ),
    );
    const other = await opened("/other");
    const { refused } = await agent("a");
    const failing = holdSaves("/copy");
    const deleting = copy.human.execute("deleteNodes", { nodeIds: [title] });
    await failing.begun;
    // Its deletion is taken back below: only a guess would have written in the other one.
    expect(await refused("set_text", { nodeId: title, text: "Whose?" })).toMatchObject({
      reason: "file-required",
    });
    failing.end({ ok: false, message: "No." });
    expect(await deleting).toMatchObject({ reason: "save-failed" });
    expect(titleIn(await textOf(other))).toBe("Title");

    // A comment names the node it was on, deleted since: the document does not hold that one.
    saving = async () => ({ ok: true });
    await copy.human.execute("deleteNodes", { nodeIds: [board] });
    expect(await textOf(copy)).toContain(`"${board}"`);
    const slow = holdSaves("/copy");
    const adding = copy.human.execute("createPage", { name: "Unrelated" });
    await slow.begun;
    expect(await copy.host.holds([board, title, commentId, pageId])).toEqual({
      ok: true,
      ids: [commentId, pageId],
    });
    slow.end({ ok: true });
    await adding;
  }, 10_000);

  test("a slow save holds its document alone, and no staged read", async () => {
    const slow = await opened("/slow");
    const free = await opened("/free");
    const a = await agent("a");
    const b = await agent("b");
    const { transactionId } = await a.call("begin_transaction", { file: "/slow" });
    await a.call("set_text", { nodeId: title, text: "Staged", transactionId });
    const held = holdSaves("/slow");

    const order: string[] = [];
    await slow.follow({ changed: ({ author }) => order.push(author.kind), ended() {} });
    const writing = b.call("set_text", { nodeId: title, text: "Slow", file: "/slow" });
    await held.begun;
    const asked = gate<void>();
    const { describe: describeNodes } = slow.host;
    slow.host.describe = (...args) => {
      asked.open();
      return describeNodes(...args);
    };
    const reading = b.call("get_node", { nodeId: title, file: "/slow" });
    await asked.passed;
    const hand = slow.human.execute("setText", { nodeId: title, text: "By hand" });
    // Neither waits for that save: this would hang.
    expect(await a.call("get_node", { nodeId: title, transactionId })).toMatchObject({
      node: { text: "Staged" },
    });
    await a.call("set_text", { nodeId: title, text: "Staged again", transactionId });
    await b.call("set_text", { nodeId: title, text: "Free", file: "/free" });
    expect(titleIn(await textOf(free))).toBe("Free");
    expect(order).toEqual([]);

    held.end({ ok: true });
    await Promise.all([writing, hand]);
    // The read came between the two writes.
    expect((await reading).node).toMatchObject({ text: "Slow" });
    expect(order).toEqual(["agent", "human"]);
    expect(await a.refused("commit_transaction", { transactionId })).toMatchObject({
      reason: "changed-since-begin",
    });
  });
});

const textOnDisk = (path: string) => {
  const saved = openDocument(disk.get(path) ?? "");
  const node = saved.ok ? saved.document.nodes[title] : undefined;
  return node?.type === "Text" ? node.text : undefined;
};
/** Lets each save that waits end, in turn. */
function heldSaves() {
  const waiting: PromiseWithResolvers<WriteResult>[] = [];
  saving = () => {
    const save = Promise.withResolvers<WriteResult>();
    waiting.push(save);
    return save.promise;
  };
  return waiting;
}
const settle = async () => {
  // oxlint-disable-next-line no-await-in-loop -- each turn runs what the one before it left
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
};
const restart = async (options: Partial<DocumentServiceOptions> = {}) => {
  await server.close();
  await service.end();
  await start({ savesFirst: false, autosaves: true, ...options });
};
const moveTo = (document: ServedDocument, to: string) =>
  document.move(to, async () => ({ ok: true }));

describe("saved after each change", () => {
  const AGENT = { kind: "agent", id: "a" } as const;
  const write = (document: ServedDocument, text: string) =>
    document.host.execute("setText", { nodeId: title, text }, AGENT);

  test("nobody waits for the disk, and of the changes made meanwhile only the last is written", async () => {
    await restart();
    const saves = heldSaves();
    const document = await load("/a");
    expect(document.state().unsaved).toBe(false);
    for (const text of ["1", "2", "3"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other, as an agent
      expect(await write(document, text)).toMatchObject({ ok: true });
    }
    await settle();
    expect(saves).toHaveLength(1);
    expect([document.state().unsaved, document.settled]).toEqual([true, false]);
    saves[0]?.resolve({ ok: true });
    await settle();
    expect(saves).toHaveLength(2);
    saves[1]?.resolve({ ok: true });
    await settle();
    expect(saves).toHaveLength(2);
    expect(textOnDisk("/a")).toBe("3");
    expect([document.state().unsaved, document.settled]).toEqual([false, true]);
  });

  test("a save that fails is told, and tried again at the next change", async () => {
    await restart();
    const document = await load("/a");
    let changed = 0;
    await document.follow({ changed() {}, ended() {}, stateChanged: () => changed++ });
    saving = async () => ({ ok: false, message: "No space left." });
    await write(document, "1");
    await settle();
    expect(document.state()).toMatchObject({ unsaved: true, saveError: "No space left." });
    expect(changed).toBeGreaterThan(0);
    saving = async () => ({ ok: true });
    await settle();
    expect(document.state().unsaved).toBe(true);
    await write(document, "2");
    await settle();
    expect(document.state()).toMatchObject({ unsaved: false, saveError: null });
    expect(textOnDisk("/a")).toBe("2");
  });

  test("a move and a close wait for the save running, and nothing is written after them", async () => {
    await restart();
    const saves = heldSaves();
    const document = await load("/a");
    await write(document, "1");
    await settle();
    const moved = document.move("/b", async () => {
      disk.set("/b", disk.get("/a") as string);
      return { ok: true };
    });
    const closed = service.close(document);
    await settle();
    expect(document.path).toBe("/a");
    saves[0]?.resolve({ ok: true });
    expect([await moved, await closed]).toEqual([{ ok: true }, true]);
    expect([saves.length, textOnDisk("/b")]).toEqual([1, "1"]);
  });

  test("held, every document stays as it is until it goes on, or ends", async () => {
    await restart();
    const [a, b] = [await load("/a"), await load("/b")];
    for (const each of [a, b]) service.open(each);
    saving = async (path) => (path === "/a" ? { ok: true } : { ok: false, message: "Full." });
    await Promise.all([write(a, "1"), write(b, "1")]);
    const held = await service.pause();
    expect(held.unsaved).toEqual([{ document: b, message: "Full." }]);
    let answered = false;
    const waiting = write(a, "2").then((result) => {
      answered = true;
      return result;
    });
    await settle();
    expect([answered, textOnDisk("/a")]).toEqual([false, "1"]);
    held.resume();
    expect(await waiting).toMatchObject({ ok: true });
    await settle();
    expect(textOnDisk("/a")).toBe("2");

    const last = await service.pause();
    const late = write(a, "3");
    last.end();
    expect(await late).toMatchObject({ ok: false, reason: "document-changed" });
    expect(service.documents.list()).toEqual([]);
    await settle();
    expect([textOnDisk("/a"), textOnDisk("/b")]).toEqual(["2", "Title"]);
  });

  test("a path nobody was told of is free once its file is renamed; one told of is not", async () => {
    await restart({ keepsPaths: "told", ignoresCase: true });
    const [mine, theirs] = [await load("/mine"), await load("/theirs")];
    theirs.tellPath();
    await moveTo(mine, "/mine-2");
    await moveTo(theirs, "/theirs-2");
    const paths = ["/mine", "/theirs", "/MINE-2", "/THEIRS"];
    expect(paths.map((path) => service.taker(path)?.how)).toEqual([
      undefined,
      "former",
      "here",
      "former",
    ]);
    // A folder at the path of a document would be in the way of its next save.
    expect([
      service.taker("/mine-2/x")?.how,
      service.taker("/Theirs/x/y")?.how,
      service.taker("/mine-2-x")?.how,
    ]).toEqual(["under", "under", undefined]);
  });
});
