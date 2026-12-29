import {
  type Author,
  type ChangeSummary,
  type CommandName,
  createDocument,
  createSession,
} from "@opendesign/core";
import { describe, expect, test } from "bun:test";
import {
  CHANGE_LOG_LIMIT,
  createChangeFeed,
  createMemoryHost,
  MAX_WAIT_MS,
  type WaitForChangesRequest,
} from "../src/index.ts";
import {
  canonical,
  connect,
  connectClient,
  expectSchemaRefusal,
  memoryFixture,
  output,
  type ToolResult,
  toolError,
} from "./helpers.ts";

const human: Author = { kind: "human" };
const me: Author = { kind: "agent", id: "test-agent" };
const other: Author = { kind: "agent", id: "other" };

const touched = (id: string): ChangeSummary => ({
  nodes: [{ id, changes: ["restyled"] }],
  pages: [],
  tokens: [],
  modes: false,
  comments: [],
  notes: false,
});

function request(partial: Partial<WaitForChangesRequest> = {}): WaitForChangesRequest {
  return { timeoutMs: 0, authors: "human", caller: me, ...partial };
}

const ids = (found: { changes: { summary: ChangeSummary }[] }) =>
  found.changes.map((change) => change.summary.nodes[0]?.id);

describe("change feed", () => {
  test("reports changes after a cursor, in order, and a cursor that skips them", async () => {
    const feed = createChangeFeed({ id: "f" });
    expect(feed.cursor).toBe("f:0");
    feed.record(human, touched("1-a"), 10);
    feed.record(human, touched("2-a"), 20);
    const all = await feed.wait(request({ since: "f:0" }));
    if (!all.ok) throw new Error("ended");
    expect(ids(all)).toEqual(["1-a", "2-a"]);
    expect(all).toMatchObject({ cursor: "f:2", expired: false });
    expect(all.changes[0]).toEqual({ author: human, time: 10, summary: touched("1-a") });
    const later = await feed.wait(request({ since: "f:1" }));
    if (!later.ok) throw new Error("ended");
    expect(ids(later)).toEqual(["2-a"]);
    // From the latest cursor, nothing yet.
    expect(await feed.wait(request({ since: all.cursor }))).toEqual({
      ok: true,
      cursor: "f:2",
      changes: [],
      expired: false,
    });
  });

  test("keeps at most its limit: a cursor older than what it keeps has expired", async () => {
    const feed = createChangeFeed({ id: "f", limit: 3 });
    for (let i = 1; i <= 5; i++) feed.record(human, touched(`${i}-a`), i);
    // Changes 3 to 5 are kept: a wait from 2 has them all, one from 1 missed change 2.
    const kept = await feed.wait(request({ since: "f:2" }));
    if (!kept.ok) throw new Error("ended");
    expect(ids(kept)).toEqual(["3-a", "4-a", "5-a"]);
    expect(await feed.wait(request({ since: "f:1" }))).toEqual({
      ok: true,
      cursor: "f:5",
      changes: [],
      expired: true,
    });
    expect(CHANGE_LOG_LIMIT).toBeGreaterThanOrEqual(100);
  });

  test.each(["g:0", "f:9", "f:-1", "f:01", "f", "", "f:1.5", "f:0:0"])(
    "a cursor this feed never gave (%p) has expired",
    async (since) => {
      const feed = createChangeFeed({ id: "f" });
      feed.record(human, touched("1-a"), 1);
      expect(await feed.wait(request({ since }))).toEqual({
        ok: true,
        cursor: "f:1",
        changes: [],
        expired: true,
      });
    },
  );

  test("skips the caller's own changes, and other agents' unless asked", async () => {
    const feed = createChangeFeed({ id: "f" });
    feed.record(me, touched("1-a"), 1);
    feed.record(other, touched("2-a"), 2);
    feed.record(human, touched("3-a"), 3);
    const by = async (authors: WaitForChangesRequest["authors"]) => {
      const found = await feed.wait(request({ since: "f:0", authors }));
      return found.ok ? ids(found) : "ended";
    };
    expect(await by("human")).toEqual(["3-a"]);
    expect(await by("agents")).toEqual(["2-a"]);
    expect(await by("all")).toEqual(["2-a", "3-a"]);
    // The human is never the caller: a human caller still gets the human's changes.
    const found = await feed.wait(request({ since: "f:0", caller: human, authors: "all" }));
    expect(found.ok && ids(found)).toEqual(["1-a", "2-a", "3-a"]);
  });

  test("a wait returns at the first change it counts, its cursor past the ones it skipped", async () => {
    const feed = createChangeFeed({ id: "f" });
    const waiting = feed.wait(request({ timeoutMs: 5000 }));
    expect(feed.waiting).toBe(1);
    feed.record(me, touched("1-a"), 1);
    expect(feed.waiting).toBe(1);
    feed.record(human, touched("2-a"), 2);
    const found = await waiting;
    expect(found).toMatchObject({ ok: true, cursor: "f:2", expired: false });
    expect(found.ok && ids(found)).toEqual(["2-a"]);
    expect(feed.waiting).toBe(0);
  });

  test("changes a wait skips never expire it, even past the bound", async () => {
    const feed = createChangeFeed({ id: "f", limit: 3 });
    const waiting = feed.wait(request({ timeoutMs: 5000 }));
    for (let i = 1; i <= 5; i++) feed.record(me, touched(`${i}-a`), i);
    expect(feed.waiting).toBe(1);
    feed.record(human, touched("6-a"), 6);
    const found = await waiting;
    expect(found).toMatchObject({ ok: true, cursor: "f:6", expired: false });
    expect(found.ok && ids(found)).toEqual(["6-a"]);
  });

  test("a wait ends at its timeout with nothing, the cursor past what it skipped", async () => {
    const feed = createChangeFeed({ id: "f" });
    const waiting = feed.wait(request({ timeoutMs: 30 }));
    feed.record(me, touched("1-a"), 1);
    expect(await waiting).toEqual({ ok: true, cursor: "f:1", changes: [], expired: false });
    expect(feed.waiting).toBe(0);
  });

  test("an aborted wait ends at once and leaves nothing behind", async () => {
    const feed = createChangeFeed({ id: "f" });
    const abort = new AbortController();
    const waiting = feed.wait(request({ timeoutMs: 60_000, signal: abort.signal }));
    expect(feed.waiting).toBe(1);
    abort.abort();
    expect(await waiting).toMatchObject({ ok: true, changes: [] });
    expect(feed.waiting).toBe(0);
    // Already aborted: never kept.
    expect(await feed.wait(request({ timeoutMs: 60_000, signal: abort.signal }))).toMatchObject({
      ok: true,
    });
    expect(feed.waiting).toBe(0);
  });

  test("ending the feed ends every wait, and every later one", async () => {
    const feed = createChangeFeed({ id: "f" });
    const waiting = feed.wait(request({ timeoutMs: 60_000 }));
    feed.end();
    expect(await waiting).toEqual({ ok: false, reason: "ended" });
    expect(await feed.wait(request())).toEqual({ ok: false, reason: "ended" });
    expect(feed.waiting).toBe(0);
  });
});

/** Resolves once `condition` holds, checking every few milliseconds for up to a second. */
function until(condition: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const started = Date.now();
    const check = () => {
      if (condition() || Date.now() - started > 1000) resolve();
      else setTimeout(check, 5);
    };
    check();
  });
}

/** A fixture with a page and an artboard made by the human, and the MCP over HTTP. */
async function fixture(name = "test-agent") {
  const f = memoryFixture();
  const run = <O>(author: Author, command: string, input: unknown): O => {
    const result = f.session.execute(command, input, { author, time: 0 });
    if (!result.ok) throw new Error(result.message);
    return result.output as O;
  };
  const { pageId } = run<{ pageId: string }>(human, "createPage", { name: "P" });
  const { nodeId: board } = run<{ nodeId: string }>(human, "createArtboard", {
    pageId,
    name: "Board",
    width: 100,
    height: 100,
  });
  const connection = await connect(f.host, { name });
  /** A change by `author` through the host, as the window reports one. */
  const change = <N extends CommandName>(author: Author, command: N, input: unknown) =>
    f.host.execute(command, input, author);
  return { ...f, ...connection, pageId, board, change };
}

type Waited = {
  cursor: string;
  changes: Record<string, unknown>[];
  expired?: boolean;
};

describe("wait_for_changes", () => {
  test("returns on the human's change, with what it touched, and not on the caller's own", async () => {
    const f = await fixture();
    try {
      const { cursor } = output<Waited>(await f.call("wait_for_changes", { timeoutMs: 0 }));
      const waiting = f.call("wait_for_changes", { since: cursor, timeoutMs: 5000 });
      // The caller's own write is skipped, the human's ends the wait.
      output(
        await f.call("set_styles", {
          nodeIds: [f.board],
          declarations: [{ property: "color", value: "red" }],
        }),
      );
      // Refused: reports nothing.
      await f.change(human, "setText", { nodeId: "zz-unknown", text: "x" });
      await f.change(human, "setStyles", {
        nodeIds: [f.board],
        declarations: [{ property: "padding", value: "8px" }],
      });
      const waited = output<Waited>(await waiting);
      expect(waited.changes).toEqual([
        {
          author: human,
          time: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
          nodes: [{ id: f.board, changes: ["restyled"] }],
        },
      ]);
      expect(waited.expired).toBeUndefined();
      // The next wait starts after both: nothing is reported twice.
      const next = output<Waited>(
        await f.call("wait_for_changes", { since: waited.cursor, timeoutMs: 0 }),
      );
      expect(next).toEqual({ cursor: waited.cursor, changes: [] });
    } finally {
      await f.close();
    }
  });

  test("returns at once with what changed since its cursor; with `all`, other agents' too", async () => {
    const f = await fixture();
    try {
      const { cursor } = output<Waited>(await f.call("wait_for_changes", { timeoutMs: 0 }));
      await f.change(other, "setStyles", {
        nodeIds: [f.board],
        declarations: [{ property: "color", value: "red" }],
      });
      await f.change(human, "createPage", { name: "Two" });
      const humanOnly = output<Waited>(await f.call("wait_for_changes", { since: cursor }));
      expect(humanOnly.changes).toEqual([
        {
          author: human,
          time: expect.any(String),
          pages: [{ id: expect.any(String), change: "created" }],
        },
      ]);
      const all = output<Waited>(
        await f.call("wait_for_changes", { since: cursor, authors: "all", timeoutMs: 0 }),
      );
      expect(all.changes.map((change) => change.author)).toEqual([other, human]);
      const agents = output<Waited>(
        await f.call("wait_for_changes", { since: cursor, authors: "agents", timeoutMs: 0 }),
      );
      expect(agents.changes.map((change) => change.author)).toEqual([other]);
    } finally {
      await f.close();
    }
  });

  test("at the timeout, returns no change and a cursor past the caller's own", async () => {
    const f = await fixture();
    try {
      const { cursor } = output<Waited>(await f.call("wait_for_changes", { timeoutMs: 0 }));
      output(await f.call("create_page", { name: "Mine" }));
      const started = performance.now();
      const waited = output<Waited>(
        await f.call("wait_for_changes", { since: cursor, timeoutMs: 50 }),
      );
      expect(performance.now() - started).toBeGreaterThanOrEqual(45);
      expect(waited.changes).toEqual([]);
      expect(waited.cursor).not.toBe(cursor);
    } finally {
      await f.close();
    }
  });

  test("a new or resolved comment is reported; the caller's reply is not", async () => {
    const f = await fixture();
    try {
      const { cursor } = output<Waited>(await f.call("wait_for_changes", { timeoutMs: 0 }));
      const added = await f.change(human, "addComment", { nodeId: f.board, text: "Wider?" });
      if (!added.ok) throw new Error(added.message);
      const { commentId } = added.output as { commentId: string };
      output(await f.call("reply_to_comment", { commentId, text: "On it" }));
      await f.change(human, "resolveComment", { commentId });
      const waited = output<Waited>(await f.call("wait_for_changes", { since: cursor }));
      expect(waited.changes.map((change) => change.comments)).toEqual([
        [{ id: commentId, changes: ["created"] }],
        [{ id: commentId, changes: ["resolved"] }],
      ]);
    } finally {
      await f.close();
    }
  });

  test("an expired cursor says so, with the cursor to go on from", async () => {
    const f = await fixture();
    try {
      const waited = output<Waited>(
        await f.call("wait_for_changes", { since: "another-document:3", timeoutMs: 5000 }),
      );
      expect(waited).toEqual({ cursor: "memory:0", changes: [], expired: true });
    } finally {
      await f.close();
    }
  });

  test("a document closed while it waits fails it with no-document-open", async () => {
    const f = await fixture();
    try {
      const waiting = f.call("wait_for_changes", { timeoutMs: 5000 });
      await Bun.sleep(20);
      f.feed.end();
      expect(toolError(await waiting)).toMatchObject({ kind: "host", reason: "no-document-open" });
    } finally {
      await f.close();
    }
  });

  test("a client that reconnects resumes from its cursor", async () => {
    const f = await fixture();
    try {
      const { cursor } = output<Waited>(await f.call("wait_for_changes", { timeoutMs: 0 }));
      await f.client.close();
      // While no client is connected, the human works.
      await f.change(human, "createPage", { name: "While away" });
      const client = await connectClient(f.server.url, "test-agent");
      try {
        const result = (await client.callTool({
          name: "wait_for_changes",
          arguments: { since: cursor, timeoutMs: 0 },
        })) as ToolResult;
        expect(output<Waited>(result).changes).toHaveLength(1);
      } finally {
        await client.close();
      }
    } finally {
      await f.server.close();
    }
  });

  test("a client that disconnects while waiting leaves nothing behind", async () => {
    const f = await fixture();
    try {
      const abort = new AbortController();
      const waiting = f.client
        .callTool(
          { name: "wait_for_changes", arguments: { timeoutMs: MAX_WAIT_MS } },
          { signal: abort.signal },
        )
        .catch(() => "aborted");
      await until(() => f.feed.waiting === 1);
      expect(f.feed.waiting).toBe(1);
      abort.abort();
      expect(await waiting).toBe("aborted");
      await until(() => f.feed.waiting === 0);
      expect(f.feed.waiting).toBe(0);
    } finally {
      await f.close();
    }
  });

  test.each([
    { timeoutMs: -1 },
    { timeoutMs: MAX_WAIT_MS + 1 },
    { timeoutMs: 1.5 },
    { authors: "everyone" },
    { since: 3 },
    { extra: true },
  ])("refuses %j", async (args) => {
    const f = await fixture();
    try {
      expectSchemaRefusal(await f.call("wait_for_changes", args));
    } finally {
      await f.close();
    }
  });
});

/** The fixture with two comments by the human on the artboard. */
async function withComments() {
  const f = await fixture();
  const add = async (text: string) => {
    const added = await f.change(human, "addComment", { nodeId: f.board, text });
    if (!added.ok) throw new Error(added.message);
    return (added.output as { commentId: string }).commentId;
  };
  return { ...f, first: await add("Wider?"), second: await add("Darker?") };
}

describe("comment tools", () => {
  test("get_comments lists them oldest first, with replies, and only unresolved ones on request", async () => {
    const f = await withComments();
    try {
      const { replyId } = output<{ replyId: string }>(
        await f.call("reply_to_comment", { commentId: f.first, text: " Done.\r\nWider by 40px " }),
      );
      expect(output(await f.call("resolve_comment", { commentId: f.first }))).toEqual({});
      const { comments } = output<{ comments: Record<string, unknown>[] }>(
        await f.call("get_comments"),
      );
      expect(comments).toEqual([
        {
          id: f.first,
          nodeId: f.board,
          detached: false,
          nodeName: "Board",
          pageId: f.pageId,
          text: "Wider?",
          author: human,
          time: expect.any(String),
          resolved: true,
          replies: [
            { id: replyId, text: "Done.\nWider by 40px", author: me, time: expect.any(String) },
          ],
        },
        expect.objectContaining({ id: f.second, resolved: false, replies: [] }),
      ]);
      const open = output<{ comments: { id: string }[] }>(
        await f.call("get_comments", { unresolvedOnly: true }),
      );
      expect(open.comments.map((comment) => comment.id)).toEqual([f.second]);
    } finally {
      await f.close();
    }
  });

  test("a comment whose node was deleted is listed, detached", async () => {
    const f = await withComments();
    try {
      await f.change(human, "deleteNodes", { nodeIds: [f.board] });
      const { comments } = output<{ comments: Record<string, unknown>[] }>(
        await f.call("get_comments"),
      );
      expect(comments[0]).toMatchObject({
        nodeId: f.board,
        detached: true,
        nodeName: null,
        pageId: null,
      });
    } finally {
      await f.close();
    }
  });

  test("resolve_comment reopens with `resolved: false`, and changes nothing when already so", async () => {
    const f = await withComments();
    try {
      output(await f.call("resolve_comment", { commentId: f.first, resolved: false }));
      expect(f.session.document.comments[f.first]?.resolved).toBe(false);
      output(await f.call("resolve_comment", { commentId: f.first }));
      const before = canonical(f.session);
      output(await f.call("resolve_comment", { commentId: f.first, resolved: true }));
      expect(canonical(f.session)).toBe(before);
    } finally {
      await f.close();
    }
  });

  test.each([
    ["reply_to_comment", { commentId: "zz-unknown", text: "x" }, "rejected"],
    ["reply_to_comment", { commentId: "FIRST", text: "  " }, "invalid-input"],
    ["resolve_comment", { commentId: "zz-unknown" }, "rejected"],
  ] as const)("%s refuses %j, the document unchanged", async (tool, args, reason) => {
    const f = await withComments();
    try {
      const before = canonical(f.session);
      const input = { ...args, commentId: args.commentId === "FIRST" ? f.first : args.commentId };
      expect(toolError(await f.call(tool, input))).toMatchObject({ kind: "command", reason });
      expect(canonical(f.session)).toBe(before);
    } finally {
      await f.close();
    }
  });

  test.each([
    ["get_comments", { unresolvedOnly: "yes" }],
    ["reply_to_comment", { commentId: "c" }],
    ["reply_to_comment", { commentId: "c", text: "x", extra: 1 }],
    ["resolve_comment", { commentId: "c", resolved: "no" }],
  ] as const)("%s's schema refuses %j", async (tool, args) => {
    const f = await withComments();
    try {
      expectSchemaRefusal(await f.call(tool, args));
    } finally {
      await f.close();
    }
  });

  test("a memory host with no document fails every comment tool with its reason", async () => {
    const session = createSession({ document: createDocument(), sessionSuffix: "z" });
    expect(session.document.comments).toEqual({});
    const connection = await connect(createMemoryHost("no-document-open", () => 0));
    try {
      const results = await Promise.all([
        connection.call("get_comments", {}),
        connection.call("reply_to_comment", { commentId: "c", text: "x" }),
        connection.call("resolve_comment", { commentId: "c" }),
        connection.call("wait_for_changes", { timeoutMs: 0 }),
      ]);
      for (const result of results) {
        expect(toolError(result)).toMatchObject({ kind: "host", reason: "no-document-open" });
      }
    } finally {
      await connection.close();
    }
  });
});
