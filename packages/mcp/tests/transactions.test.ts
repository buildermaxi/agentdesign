import { type Session, serializeDocument } from "@opendesign/core";
import { afterEach, describe, expect, test } from "bun:test";
import {
  createTransactions,
  type DocumentHost,
  hostFailure,
  TRANSACTION_IDLE_MS,
  type Transactions,
  type TransactionOptions,
} from "../src/index.ts";
import {
  canonical,
  type Connection,
  connect,
  fakeApp,
  fakeRenderer,
  memoryFixture,
  openDocuments,
  output,
  toolError,
} from "./helpers.ts";

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

const noop = () => {};

/** The only open document, as the transactions take it. */
const only = (host: DocumentHost) => ({ path: null, host, file: async () => null });

/** Timers a test moves by hand. */
function manualTimers() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; run: () => void }>();
  return {
    timers: {
      setTimeout(run: () => void, ms: number) {
        const handle = next++;
        pending.set(handle, { at: now + ms, run });
        return handle;
      },
      clearTimeout(handle: unknown) {
        pending.delete(handle as number);
      },
    } satisfies TransactionOptions["timers"],
    advance(ms: number) {
      now += ms;
      for (const [handle, timer] of [...pending].toSorted((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now) continue;
        pending.delete(handle);
        timer.run();
      }
    },
  };
}

/**
 * Page "P" > artboard "Board", built by the human; transactions on the memory host; a client
 * named `name` connected (more with `client`).
 */
async function fixture(name = "agent-a") {
  const { session, host, canvas, feed } = memoryFixture();
  const human = { author: { kind: "human" } as const, time: 0 };
  const page = session.execute("createPage", { name: "P" }, human);
  if (!page.ok) throw new Error(page.message);
  const board = session.execute(
    "createArtboard",
    { pageId: page.output.pageId, name: "Board", width: 100, height: 100 },
    human,
  );
  if (!board.ok) throw new Error(board.message);
  const clock = manualTimers();
  const transactions = createTransactions({ timers: clock.timers });
  // Far apart, so no two of the human's writes share a history entry.
  let humanTime = 10_000_000;
  const { renderer, requests } = fakeRenderer();
  const client = async (clientName: string) => {
    const connection = await connect(host, { name: clientName, transactions, renderer });
    open.push(connection);
    return connection.call;
  };
  const call = await client(name);
  return {
    session,
    host,
    canvas,
    feed,
    clock,
    transactions,
    requests,
    board: board.output.nodeId,
    pageId: page.output.pageId,
    call,
    client,
    /** A write by the human on the canvas. */
    humanWrites(input: { pageId?: string; name: string }) {
      const result = session.execute(
        "renamePage",
        { pageId: input.pageId ?? page.output.pageId, name: input.name },
        { author: { kind: "human" }, time: (humanTime += 10_000) },
      );
      if (!result.ok) throw new Error(result.message);
    },
  };
}

async function begin(call: Connection["call"]): Promise<string> {
  return output<{ transactionId: string }>(await call("begin_transaction")).transactionId;
}

const INSERT = (parent: string, transactionId?: string) => ({
  parent,
  html: `<p data-od-name="Staged">Staged text</p>`,
  ...(transactionId === undefined ? {} : { transactionId }),
});

/** The names of the pages a client reads in its transaction. */
async function pages(call: Connection["call"], transactionId: string): Promise<string[]> {
  return output<{ pages: { name: string }[] }>(await call("get_tree", { depth: 0, transactionId }))
    .pages.map((page) => page.name)
    .toSorted();
}

/** Every state the history goes through, undoing then redoing all of it: its fingerprint. */
function historyTrace(session: Session): string[] {
  const states = [serializeDocument(session.document)];
  let undone = 0;
  while (session.undo().ok) {
    undone++;
    states.push(serializeDocument(session.document));
  }
  for (let i = 0; i < undone; i++) session.redo();
  return states;
}

describe("staging", () => {
  test("writes with the ID change only the copy: the document, the history and the feed wait", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const trace = historyTrace(f.session);
    const id = await begin(f.call);
    const inserted = output<{ nodeIds: string[] }>(
      await f.call("insert_html", INSERT(f.board, id)),
    );
    const [staged = ""] = inserted.nodeIds;
    expect(canonical(f.session)).toBe(before);
    expect(historyTrace(f.session)).toEqual(trace);
    expect(f.feed.cursor).toBe(
      output<{ cursor: string }>(await f.call("wait_for_changes", { timeoutMs: 0 })).cursor,
    );

    // Reads with the ID see the copy; without it, the document.
    const withId = output<{ nodes: { id: string }[] }>(
      await f.call("get_node", { nodeIds: [staged], transactionId: id }),
    );
    expect(withId.nodes.map((node) => node.id)).toEqual([staged]);
    expect(toolError(await f.call("get_node", { nodeId: staged }))).toMatchObject({
      kind: "read",
    });
    const found = output<{ total: number }>(
      await f.call("find_nodes", { name: "Staged", transactionId: id }),
    );
    expect(found.total).toBe(1);
    expect(output<{ total: number }>(await f.call("find_nodes", { name: "Staged" })).total).toBe(0);

    // A screenshot with the ID renders the copy.
    output(await f.call("screenshot", { nodeId: staged, transactionId: id }));
    expect(f.requests.at(-1)?.html).toContain("Staged text");
  });

  test("the images a staged block uses are listed until it ends: a library cleanup keeps them (#71)", async () => {
    const f = await fixture();
    const hash = "a".repeat(64);
    expect(f.transactions.assetReferences()).toEqual([]);
    const id = await begin(f.call);
    output(
      await f.call("insert_html", {
        parent: f.board,
        html: `<img src="asset://${hash}" style="width: 10px; height: 10px">`,
        transactionId: id,
      }),
    );
    expect(f.transactions.assetReferences()).toEqual([`asset://${hash}`]);
    output(await f.call("rollback_transaction", { transactionId: id }));
    expect(f.transactions.assetReferences()).toEqual([]);
  });

  test("get_transaction_diff lists what the block changes", async () => {
    const f = await fixture();
    const id = await begin(f.call);
    const [staged = ""] = output<{ nodeIds: string[] }>(
      await f.call("insert_html", INSERT(f.board, id)),
    ).nodeIds;
    output(
      await f.call("set_styles", {
        nodeIds: [f.board],
        declarations: [{ property: "opacity", value: "0.5" }],
        transactionId: id,
      }),
    );
    const { diff } = output<{ diff: Record<string, Record<string, unknown>> }>(
      await f.call("get_transaction_diff", { transactionId: id }),
    );
    expect(diff.nodes).toEqual({
      added: [staged],
      removed: [],
      moved: [],
      changed: [
        { id: f.board, properties: [{ property: "styles.opacity", before: null, after: "0.5" }] },
      ],
    });
  });

  test("a staged write keeps the agent's working marks alive", async () => {
    const f = await fixture();
    const id = await begin(f.call);
    output(await f.call("insert_html", INSERT(f.board, id)));
    expect(f.canvas.active).toEqual(["agent-a"]);
  });
});

describe("commit", () => {
  test("applies the block as one history entry by the agent, undone in one step", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const entries = historyTrace(f.session).length;
    const { cursor } = output<{ cursor: string }>(
      await f.call("wait_for_changes", { timeoutMs: 0 }),
    );
    const id = await begin(f.call);
    output(await f.call("insert_html", INSERT(f.board, id)));
    output(await f.call("create_page", { name: "Second", transactionId: id }));
    const committed = output<{ alreadyCommitted: boolean; diff: { pages: { added: string[] } } }>(
      await f.call("commit_transaction", { transactionId: id }),
    );
    expect(committed.alreadyCommitted).toBe(false);
    expect(committed.diff.pages.added).toHaveLength(1);
    expect(Object.values(f.session.document.pages).map((page) => page.name)).toContain("Second");
    expect(historyTrace(f.session)).toHaveLength(entries + 1);
    // Reported once, under the agent, to whoever waits for changes.
    const other = await f.client("watcher");
    const { changes } = output<{ changes: { author: unknown }[] }>(
      await other("wait_for_changes", { since: cursor, authors: "agents", timeoutMs: 0 }),
    );
    expect(changes).toEqual([
      expect.objectContaining({ author: { kind: "agent", id: "agent-a" } }),
    ]);
    expect(f.session.undo().ok).toBe(true);
    expect(canonical(f.session)).toBe(before);
  });

  test("asked again after it committed, it says so and applies nothing more", async () => {
    const f = await fixture();
    const id = await begin(f.call);
    output(await f.call("create_page", { name: "Once", transactionId: id }));
    output(await f.call("commit_transaction", { transactionId: id }));
    const after = canonical(f.session);
    expect(
      output<{ alreadyCommitted: boolean }>(
        await f.call("commit_transaction", { transactionId: id }),
      ).alreadyCommitted,
    ).toBe(true);
    expect(canonical(f.session)).toBe(after);
    // Any other call naming it says it ended.
    expect(
      toolError(await f.call("create_page", { name: "Late", transactionId: id })),
    ).toMatchObject({ kind: "transaction", reason: "transaction-ended", ended: "committed" });
  });

  test("is refused, with what changed, when the document changed since begin; stays open", async () => {
    const f = await fixture();
    const id = await begin(f.call);
    output(await f.call("create_page", { name: "Staged", transactionId: id }));
    f.humanWrites({ name: "Renamed by the human" });
    const before = canonical(f.session);
    const refused = toolError(await f.call("commit_transaction", { transactionId: id }));
    expect(refused).toMatchObject({ kind: "transaction", reason: "changed-since-begin" });
    expect(refused.changes?.pages.changed).toEqual([
      {
        id: f.pageId,
        properties: [{ property: "name", before: "P", after: "Renamed by the human" }],
      },
    ]);
    expect(canonical(f.session)).toBe(before);
    // Still open: the diff reads, and once the human's change is undone the commit goes through.
    output(await f.call("get_transaction_diff", { transactionId: id }));
    expect(f.session.undo().ok).toBe(true);
    output(await f.call("commit_transaction", { transactionId: id }));
    expect(Object.values(f.session.document.pages).map((page) => page.name)).toContain("Staged");
  });
});

describe("rollback", () => {
  test("leaves the document and the history as they are, whatever the human did meanwhile", async () => {
    const f = await fixture();
    const id = await begin(f.call);
    output(await f.call("insert_html", INSERT(f.board, id)));
    f.humanWrites({ name: "Human's" });
    output(await f.call("create_page", { name: "Staged", transactionId: id }));
    f.humanWrites({ name: "Human's again" });
    const before = canonical(f.session);
    const trace = historyTrace(f.session);
    expect(
      output<{ transactionId: string }>(
        await f.call("rollback_transaction", { transactionId: id }),
      ),
    ).toEqual({ transactionId: id });
    expect(canonical(f.session)).toBe(before);
    expect(historyTrace(f.session)).toEqual(trace);
    // A repeated rollback is done already; any other call says it ended.
    output(await f.call("rollback_transaction", { transactionId: id }));
    expect(toolError(await f.call("get_transaction_diff", { transactionId: id }))).toMatchObject({
      reason: "transaction-ended",
      ended: "rolled-back",
    });
    // The agent writes to the document again.
    output(await f.call("create_page", { name: "Live" }));
  });

  test("without an ID, drops the one open under the caller's name; its owner learns how", async () => {
    const f = await fixture();
    const id = await begin(f.call);
    expect(
      output<{ transactionId: string }>(await f.call("rollback_transaction", {})).transactionId,
    ).toBe(id);
    expect(toolError(await f.call("create_page", { name: "x", transactionId: id }))).toMatchObject({
      reason: "transaction-ended",
      ended: "rolled-back-by-name",
    });
    expect(toolError(await f.call("rollback_transaction", {}))).toMatchObject({
      reason: "no-transaction",
    });
  });
});

describe("while a transaction is open", () => {
  test("a write without its ID is refused, a read without it sees the document, undo_my_changes is refused", async () => {
    const f = await fixture();
    output(await f.call("create_page", { name: "Mine, before" }));
    const id = await begin(f.call);
    const before = canonical(f.session);
    expect(toolError(await f.call("create_page", { name: "Lost?" }))).toMatchObject({
      kind: "transaction",
      reason: "transaction-open",
    });
    // A write may go into the transaction; these two take no ID, so none is asked for.
    const write = toolError(await f.call("create_page", { name: "Lost?" }));
    expect(write.message).toContain("Pass its `transactionId`");
    for (const [tool, args] of [
      ["undo_my_changes", {}],
      ["undo_comment_changes", { commentId: "x" }],
      ["checkpoint", { name: "x" }],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one call after the other
      const refused = toolError(await f.call(tool, args));
      expect(refused).toMatchObject({ kind: "transaction", reason: "transaction-open" });
      expect(refused.message).toContain("ommit or roll it back first");
      expect(refused.message).not.toContain("`transactionId`");
    }
    expect(canonical(f.session)).toBe(before);
    output(await f.call("get_tree"));
    expect(output(await f.call("list_checkpoints"))).toEqual({ checkpoints: [] });
    // What is not the document stays reachable: the selection, working marks, waiting.
    output(await f.call("get_selection"));
    output(await f.call("start_working_on_nodes", { nodeIds: [f.board] }));
    output(await f.call("wait_for_changes", { timeoutMs: 0 }));
    output(await f.call("rollback_transaction", { transactionId: id }));
    output(await f.call("create_page", { name: "After" }));
  });

  test("a second begin under the same name is refused; a client with the same name is refused writes, not captured", async () => {
    const f = await fixture();
    const id = await begin(f.call);
    expect(toolError(await f.call("begin_transaction"))).toMatchObject({
      reason: "transaction-open",
    });
    const twin = await f.client("agent-a");
    const before = canonical(f.session);
    expect(toolError(await twin("create_page", { name: "Twin's" }))).toMatchObject({
      reason: "transaction-open",
    });
    // Nothing of it went into the block either.
    const { diff } = output<{ diff: { pages: { added: string[] } } }>(
      await f.call("get_transaction_diff", { transactionId: id }),
    );
    expect(diff.pages.added).toEqual([]);
    expect(canonical(f.session)).toBe(before);
  });

  test("two clients with their own transactions never see each other's staged writes", async () => {
    const f = await fixture();
    const other = await f.client("agent-b");
    const a = await begin(f.call);
    const b = await begin(other);
    output(await f.call("create_page", { name: "A's", transactionId: a }));
    output(await other("create_page", { name: "B's", transactionId: b }));
    expect(await pages(f.call, a)).toEqual(["A's", "P"]);
    expect(await pages(other, b)).toEqual(["B's", "P"]);
    // One's ID is not the other's to use.
    expect(toolError(await other("get_tree", { transactionId: a }))).toMatchObject({
      reason: "unknown-transaction",
    });
    // B writes to the document freely: its name has no transaction of A's.
    output(await other("rollback_transaction", { transactionId: b }));
    output(await other("create_page", { name: "B live" }));
    // The first to commit wins; the other's base changed.
    output(await f.call("rollback_transaction", { transactionId: a }));
  });

  test("the first commit wins: the other transaction's commit is refused", async () => {
    const f = await fixture();
    const other = await f.client("agent-b");
    const a = await begin(f.call);
    const b = await begin(other);
    output(await f.call("create_page", { name: "A's", transactionId: a }));
    output(await other("create_page", { name: "B's", transactionId: b }));
    output(await f.call("commit_transaction", { transactionId: a }));
    expect(toolError(await other("commit_transaction", { transactionId: b }))).toMatchObject({
      reason: "changed-since-begin",
    });
  });
});

describe("endings", () => {
  test(`after ${TRANSACTION_IDLE_MS / 60_000} minutes without a call naming it, it is rolled back`, async () => {
    const f = await fixture();
    const before = canonical(f.session);
    const id = await begin(f.call);
    output(await f.call("create_page", { name: "Staged", transactionId: id }));
    f.clock.advance(TRANSACTION_IDLE_MS - 1);
    // A call naming it is activity.
    output(await f.call("get_transaction_diff", { transactionId: id }));
    f.clock.advance(TRANSACTION_IDLE_MS - 1);
    expect(f.transactions.openCount).toBe(1);
    f.clock.advance(1);
    expect(f.transactions.openCount).toBe(0);
    expect(canonical(f.session)).toBe(before);
    expect(toolError(await f.call("commit_transaction", { transactionId: id }))).toMatchObject({
      reason: "transaction-ended",
      ended: "timed-out",
    });
    // The name is free again.
    output(await f.call("create_page", { name: "Live" }));
  });

  test("a call running on it holds it open past its idle time", async () => {
    const { host } = memoryFixture();
    const clock = manualTimers();
    const transactions = createTransactions({ timers: clock.timers });
    const author = { kind: "agent", id: "a" } as const;
    const begun = await transactions.begin(author, only(host));
    if (!begun.ok) throw new Error(begun.message);
    const viewed = await transactions.view(begun.transactionId, author);
    if (!viewed.ok) throw new Error(viewed.message);
    clock.advance(TRANSACTION_IDLE_MS * 3);
    expect(transactions.openCount).toBe(1);
    viewed.view.done();
    clock.advance(TRANSACTION_IDLE_MS);
    expect(transactions.openCount).toBe(0);
  });

  test("the document replaced or closed, or the app quitting, ends it and its tools say so", async () => {
    for (const [end, ending] of [
      [(t: Transactions) => t.documentGone("memory"), "document-closed"],
      [(t: Transactions) => t.endAll("app-quitting"), "app-quitting"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one fixture per ending
      const f = await fixture();
      const before = canonical(f.session);
      // oxlint-disable-next-line no-await-in-loop -- one fixture per ending
      const id = await begin(f.call);
      // oxlint-disable-next-line no-await-in-loop -- one fixture per ending
      output(await f.call("create_page", { name: "Staged", transactionId: id }));
      end(f.transactions);
      expect(f.transactions.openCount).toBe(0);
      expect(canonical(f.session)).toBe(before);
      expect(
        // oxlint-disable-next-line no-await-in-loop -- one fixture per ending
        toolError(await f.call("get_tree", { transactionId: id })),
      ).toMatchObject({ reason: "transaction-ended", ended: ending });
    }
  });

  test("another document opened is found by the next call naming it", async () => {
    const { host, session } = memoryFixture();
    let token = "first";
    const switching: DocumentHost = {
      ...host,
      current: async () => ({ ok: true, document: token }),
    };
    const transactions = createTransactions({ timers: manualTimers().timers });
    const author = { kind: "agent", id: "a" } as const;
    const begun = await transactions.begin(author, only(switching));
    if (!begun.ok) throw new Error(begun.message);
    token = "second";
    expect(await transactions.diff(begun.transactionId, author)).toMatchObject({
      ok: false,
      reason: "transaction-ended",
      ended: "document-closed",
    });
    expect(session.canUndo).toBe(false);
  });
});

/**
 * Transactions on a memory host whose `applyBlock` (`hold`) or `read` (`holdReads`) waits until
 * `release` is called: a commit in flight.
 */
function gated() {
  const { host: inner, session } = memoryFixture();
  const human = { author: { kind: "human" } as const, time: 0 };
  const created = session.execute("createPage", { name: "P" }, human);
  if (!created.ok) throw new Error(created.message);
  let release: () => void = noop;
  /** Holds `applyBlock` (`hold`) or `read` (`holdReads`) until `release`. */
  let blockGate: Promise<void> | null = null;
  let readGate: Promise<void> | null = null;
  /** While true, the host answers `document-changed` as during a transition that may fail. */
  let switching = false;
  const gate = () => new Promise<void>((resolve) => (release = resolve));
  const hold = () => {
    blockGate = gate();
  };
  const host: DocumentHost = {
    ...inner,
    async applyBlock(author, base, patches, options) {
      if (blockGate !== null) await blockGate;
      if (switching) return hostFailure("document-changed");
      return inner.applyBlock(author, base, patches, options);
    },
    async read(options) {
      if (readGate !== null) await readGate;
      if (switching && options?.document !== undefined) return hostFailure("document-changed");
      return inner.read(options);
    },
  };
  const clock = manualTimers();
  const transactions = createTransactions({ timers: clock.timers });
  const author = { kind: "agent", id: "a" } as const;
  const opened = only(host);
  return {
    session,
    host,
    on: opened,
    clock,
    transactions,
    author,
    hold,
    holdReads() {
      readGate = gate();
    },
    release: () => release(),
    /** Starts (true) or ends (false) a transition of the file that fails: it stays open. */
    switching(on: boolean) {
      switching = on;
    },
    async begin(): Promise<string> {
      const begun = await transactions.begin(author, opened);
      if (!begun.ok) throw new Error(begun.message);
      return begun.transactionId;
    },
    async stage(id: string, name: string) {
      const viewed = await transactions.view(id, author);
      if (!viewed.ok) return viewed;
      try {
        return await viewed.view.host.execute("createPage", { name }, author);
      } finally {
        viewed.view.done();
      }
    },
    pageNames: () => Object.values(session.document.pages).map((page) => page.name),
  };
}

describe("a commit in flight (review of #155)", () => {
  test("a rollback, with or without the ID, is refused until it answers", async () => {
    const g = gated();
    const id = await g.begin();
    await g.stage(id, "Staged");
    g.hold();
    const committing = g.transactions.commit(id, g.author);
    // In flight: past its checks, waiting for the window to apply the block.
    await Bun.sleep(1);
    expect(await g.transactions.rollback(id, g.author)).toMatchObject({
      ok: false,
      reason: "busy",
    });
    expect(await g.transactions.rollback(undefined, g.author)).toMatchObject({
      ok: false,
      reason: "busy",
    });
    g.release();
    expect(await committing).toMatchObject({ ok: true, alreadyCommitted: false });
    expect(g.pageNames()).toContain("Staged");
    expect(await g.transactions.commit(id, g.author)).toMatchObject({ alreadyCommitted: true });
  });

  test("a staged write is refused until it answers, never accepted then dropped", async () => {
    const g = gated();
    const id = await g.begin();
    await g.stage(id, "First");
    g.hold();
    const committing = g.transactions.commit(id, g.author);
    // In flight: past its checks, waiting for the window to apply the block.
    await Bun.sleep(1);
    expect(await g.stage(id, "Second")).toMatchObject({ ok: false, reason: "busy" });
    g.release();
    expect(await committing).toMatchObject({ ok: true });
    expect(g.pageNames()).toContain("First");
  });

  test("the idle time passing does not end it; a commit that landed is recorded as committed", async () => {
    const g = gated();
    const id = await g.begin();
    await g.stage(id, "Staged");
    g.hold();
    const committing = g.transactions.commit(id, g.author);
    // In flight: past its checks, waiting for the window to apply the block.
    await Bun.sleep(1);
    g.clock.advance(TRANSACTION_IDLE_MS * 2);
    g.release();
    expect(await committing).toMatchObject({ ok: true, alreadyCommitted: false });
    expect(g.pageNames()).toContain("Staged");
    expect(await g.transactions.commit(id, g.author)).toMatchObject({ alreadyCommitted: true });
  });

  test("the app quitting meanwhile: a block that landed is still reported committed", async () => {
    const g = gated();
    const id = await g.begin();
    await g.stage(id, "Staged");
    g.hold();
    const committing = g.transactions.commit(id, g.author);
    // In flight: past its checks, waiting for the window to apply the block.
    await Bun.sleep(1);
    g.transactions.endAll("app-quitting");
    g.release();
    expect(await committing).toMatchObject({ ok: true, alreadyCommitted: false });
    expect(await g.transactions.commit(id, g.author)).toMatchObject({ alreadyCommitted: true });
  });

  test("an empty block is refused too when the document changed since begin", async () => {
    const g = gated();
    const id = await g.begin();
    const renamed = g.session.execute(
      "createPage",
      { name: "Human's" },
      { author: { kind: "human" }, time: 50_000 },
    );
    expect(renamed.ok).toBe(true);
    expect(await g.transactions.commit(id, g.author)).toMatchObject({
      ok: false,
      reason: "changed-since-begin",
    });
  });

  test("a refusal that finds the transaction ended meanwhile says it ended, not that it stays open", async () => {
    const g = gated();
    const id = await g.begin();
    await g.stage(id, "Staged");
    g.session.execute(
      "createPage",
      { name: "Human's" },
      { author: { kind: "human" }, time: 50_000 },
    );
    g.holdReads();
    const committing = g.transactions.commit(id, g.author);
    // In flight: past its checks, waiting for the window to apply the block.
    await Bun.sleep(1);
    await Bun.sleep(5);
    g.transactions.documentGone("memory");
    g.release();
    expect(await committing).toMatchObject({
      ok: false,
      reason: "transaction-ended",
      ended: "document-closed",
    });
  });
});

describe("a commit in flight (delta review of #155)", () => {
  for (const byName of [false, true]) {
    test(`a rollback${byName ? " by name" : ""} accepted as the commit starts: the block never lands`, async () => {
      const g = gated();
      const id = await g.begin();
      await g.stage(id, "Staged");
      const committing = g.transactions.commit(id, g.author);
      // One turn: the commit has asked for the document, not yet applied the block.
      await Promise.resolve();
      const rolledBack = await g.transactions.rollback(byName ? undefined : id, g.author);
      const committed = await committing;
      // Whichever came first, they agree with each other and with the document.
      if (rolledBack.ok) {
        expect(committed).toMatchObject({ ok: false, reason: "transaction-ended" });
        expect(g.pageNames()).not.toContain("Staged");
      } else {
        expect(rolledBack).toMatchObject({ reason: "busy" });
        expect(committed).toMatchObject({ ok: true });
        expect(g.pageNames()).toContain("Staged");
      }
    });
  }

  test("a file transition that fails while it commits ends nothing: the staged block is kept", async () => {
    const g = gated();
    const id = await g.begin();
    await g.stage(id, "Staged");
    g.session.execute(
      "createPage",
      { name: "Human's" },
      { author: { kind: "human" }, time: 50_000 },
    );
    // The block is refused (the human wrote), then the document is read while a close is saving.
    g.holdReads();
    const committing = g.transactions.commit(id, g.author);
    await Bun.sleep(1);
    g.switching(true);
    g.release();
    const refused = await committing;
    expect(refused).toMatchObject({ ok: false });
    expect(refused).not.toMatchObject({ reason: "transaction-ended" });
    // The close failed: the document is the same one, the transaction still open with its block.
    g.switching(false);
    expect(g.transactions.isOpenFor(g.author, g.host)).toBe(true);
    const diff = await g.transactions.diff(id, g.author);
    expect(diff).toMatchObject({ ok: true });
    expect(await g.transactions.commit(id, g.author)).toMatchObject({
      ok: false,
      reason: "changed-since-begin",
    });
  });

  test("the block refused during a file transition that fails: the transaction stays open", async () => {
    const g = gated();
    const id = await g.begin();
    await g.stage(id, "Staged");
    g.switching(true);
    expect(await g.transactions.commit(id, g.author)).toMatchObject({
      ok: false,
      kind: "host",
      reason: "document-changed",
    });
    g.switching(false);
    expect(await g.transactions.commit(id, g.author)).toMatchObject({ ok: true });
    expect(g.pageNames()).toContain("Staged");
  });
});

describe("begin and the document going (review of #155)", () => {
  test("a document gone while begin reads it leaves no transaction open", async () => {
    const g = gated();
    g.holdReads();
    const beginning = g.transactions.begin(g.author, g.on);
    await Bun.sleep(5);
    g.transactions.documentGone("memory");
    g.release();
    expect(await beginning).toMatchObject({ ok: false });
    expect(g.transactions.openCount).toBe(0);
    expect(g.transactions.isOpenFor(g.author, g.host)).toBe(false);
  });

  test("a closed document: a call naming its transaction says how it ended", async () => {
    const { host } = memoryFixture();
    let closed = false;
    const closing: DocumentHost = {
      ...host,
      current: async () =>
        closed
          ? { ok: false, reason: "no-document-open", message: "No document is open." }
          : host.current(),
    };
    const transactions = createTransactions({ timers: manualTimers().timers });
    const author = { kind: "agent", id: "a" } as const;
    const begun = await transactions.begin(author, only(closing));
    if (!begun.ok) throw new Error(begun.message);
    closed = true;
    transactions.documentGone("memory");
    for (const result of [
      await transactions.diff(begun.transactionId, author),
      await transactions.commit(begun.transactionId, author),
      await transactions.view(begun.transactionId, author),
    ]) {
      expect(result).toMatchObject({ reason: "transaction-ended", ended: "document-closed" });
    }
  });
});

describe("tools (review of #155)", () => {
  test("get_document_info reads the staged copy with the ID", async () => {
    const { host } = memoryFixture();
    const transactions = createTransactions({ timers: manualTimers().timers });
    const file = { path: "/a.opendesign", document: "memory", lastSave: null };
    const { documents } = openDocuments([{ host, file }]);
    const connection = await connect(documents, { transactions, app: fakeApp().app });
    open.push(connection);
    const { call } = connection;
    const id = await begin(call);
    output(await call("create_page", { name: "Staged", transactionId: id }));
    type Info = { document: { pages: { name: string }[] } };
    const staged = output<Info>(await call("get_document_info", { transactionId: id }));
    expect(staged.document.pages.map((page) => page.name)).toEqual(["Staged"]);
    expect(output<Info>(await call("get_document_info")).document.pages).toEqual([]);
  });

  test("commit_transaction is destructive: it may apply deletions", async () => {
    const { TOOLS } = await import("../src/index.ts");
    expect(TOOLS.find((tool) => tool.name === "commit_transaction")?.annotations).toMatchObject({
      destructiveHint: true,
    });
  });
});
