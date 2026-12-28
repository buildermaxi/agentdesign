import {
  type Author,
  type CommandName,
  createDocument,
  type Timers,
  WORKING_MARK_TTL_MS,
} from "@opendesign/core";
import { afterEach, describe, expect, test } from "bun:test";
import { buildGuide, createTransactions } from "../src/index.ts";
import {
  canonical,
  connect,
  type Connection,
  expectSchemaRefusal,
  memoryFixture,
  output,
  toolError,
} from "./helpers.ts";

const human: Author = { kind: "human" };
/** Shortened for the tests: the app's is `WORKING_MARK_TTL_MS`. */
const TTL_MS = 1000;

const open: Connection[] = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((connection) => connection.close()));
});

/** Timers moved by hand: `advance` fires those due. */
function manualTimers() {
  let now = 0;
  let next = 1;
  const pending = new Map<number, { at: number; run: () => void }>();
  const timers: Timers = {
    setTimeout(run, ms) {
      pending.set(next, { at: now + ms, run });
      return next++;
    },
    clearTimeout: (handle) => void pending.delete(handle as number),
  };
  const advance = (ms: number) => {
    now += ms;
    for (const [handle, timer] of pending) {
      if (timer.at > now) continue;
      pending.delete(handle);
      timer.run();
    }
  };
  return { timers, advance };
}

async function until(reached: () => boolean): Promise<void> {
  if (reached()) return;
  await Bun.sleep(1);
  await until(reached);
}

type Listed = { id: string; resolved: boolean; claimedBy?: string };
type Waited = {
  cursor: string;
  changes: { author: Author; comments?: { id: string; changes: string[] }[] }[];
};

/** Two agents, `claude` and `codex`, on one document where the user left two comments. */
async function fixture() {
  const clock = manualTimers();
  const f = memoryFixture(createDocument(), { ttlMs: TTL_MS, timers: clock.timers });
  const run = async <N extends CommandName>(name: N, input: unknown) => {
    const result = await f.host.execute(name, input, human);
    if (!result.ok) throw new Error(result.message);
    return result.output;
  };
  const { pageId } = await run("createPage", { name: "P" });
  const { nodeId } = await run("createArtboard", { pageId, name: "A", width: 10, height: 10 });
  const { commentId: first } = await run("addComment", { nodeId, text: "Wider" });
  const { commentId: second } = await run("addComment", { nodeId, text: "Darker" });
  const transactions = createTransactions();
  const claude = await connect(f.host, { name: "claude", transactions });
  const codex = await connect(f.host, { name: "codex", transactions });
  open.push(claude, codex);
  const claimedBy = async (args: Record<string, unknown> = {}) => {
    const { comments } = output<{ comments: Listed[] }>(await codex.call("get_comments", args));
    return comments.map((comment) => comment.claimedBy);
  };
  const { cursor } = output<Waited>(await codex.call("wait_for_changes", { timeoutMs: 0 }));
  /** What codex hears of the comments since the start, as `author: changes`. */
  const heard = async () => {
    const waited = output<Waited>(
      await codex.call("wait_for_changes", { since: cursor, authors: "all", timeoutMs: 0 }),
    );
    return waited.changes.flatMap(({ author, comments = [] }) =>
      comments.map(
        ({ id, changes }) =>
          `${author.kind === "human" ? "human" : author.id}: ${changes.join(" ")} ` +
          (id === first ? "first" : "second"),
      ),
    );
  };
  return { ...f, clock, run, nodeId, first, second, claude, codex, claimedBy, heard };
}

describe("claim_comment, release_comment", () => {
  test("a claim shows in get_comments and in wait_for_changes, never in the document", async () => {
    const f = await fixture();
    const before = canonical(f.session);
    expect(await f.claimedBy()).toEqual([undefined, undefined]);
    expect(output(await f.claude.call("claim_comment", { commentId: f.first }))).toEqual({});
    expect(await f.claimedBy()).toEqual(["claude", undefined]);
    // Asked again: the same claim, nothing more to hear.
    output(await f.claude.call("claim_comment", { commentId: f.first }));
    output(await f.claude.call("release_comment", { commentId: f.first }));
    output(await f.claude.call("release_comment", { commentId: f.first }));
    expect(await f.claimedBy()).toEqual([undefined, undefined]);
    expect(await f.heard()).toEqual(["claude: claimed first", "claude: released first"]);
    expect(canonical(f.session)).toBe(before);
  });

  test("a claim ends a wait for agents' changes, not one for the user's", async () => {
    const f = await fixture();
    const waiting = f.codex.call("wait_for_changes", { authors: "agents", timeoutMs: 5000 });
    const userOnly = f.codex.call("wait_for_changes", { timeoutMs: 300 });
    // Both are waiting before the claim.
    await until(() => f.feed.waiting === 2);
    output(await f.claude.call("claim_comment", { commentId: f.first }));
    expect(output<Waited>(await waiting).changes).toEqual([
      {
        author: { kind: "agent", id: "claude" },
        time: expect.any(String),
        comments: [{ id: f.first, changes: ["claimed"] }],
      } as never,
    ]);
    expect(output<Waited>(await userOnly).changes).toEqual([]);
  });

  test("a second agent is refused, naming the first, until it is released", async () => {
    const f = await fixture();
    output(await f.claude.call("claim_comment", { commentId: f.first }));
    const refused = await Promise.all(
      ["claim_comment", "release_comment"].map((tool) =>
        f.codex.call(tool, { commentId: f.first }),
      ),
    );
    for (const result of refused) {
      expect(toolError(result)).toEqual({
        kind: "claim",
        reason: "already-claimed",
        message: expect.stringContaining('"claude"'),
        claimedBy: "claude",
      });
    }
    expect(await f.claimedBy()).toEqual(["claude", undefined]);
    output(await f.claude.call("release_comment", { commentId: f.first }));
    output(await f.codex.call("claim_comment", { commentId: f.first }));
    expect(await f.claimedBy()).toEqual(["codex", undefined]);
  });

  test("a claim expires without a write; its agent's writes, a reply included, renew it", async () => {
    const f = await fixture();
    output(await f.claude.call("claim_comment", { commentId: f.first }));
    f.clock.advance(TTL_MS - 1);
    output(await f.claude.call("reply_to_comment", { commentId: f.first, text: "On it" }));
    f.clock.advance(TTL_MS - 1);
    output(await f.claude.call("set_styles", { nodeIds: [f.nodeId], style: "color: red" }));
    f.clock.advance(TTL_MS - 1);
    // Another agent's write, or a read, renews nothing.
    output(await f.codex.call("set_styles", { nodeIds: [f.nodeId], style: "color: blue" }));
    output(await f.claude.call("get_comments"));
    expect(await f.claimedBy()).toEqual(["claude", undefined]);
    f.clock.advance(1);
    expect(await f.claimedBy()).toEqual([undefined, undefined]);
    expect(await f.heard()).toEqual([
      "claude: claimed first",
      "claude: replied first",
      "claude: released first",
    ]);
  });

  test.each(["claude", "codex", "human"] as const)(
    "a comment resolved by %s is released in the same change",
    async (who) => {
      const f = await fixture();
      output(await f.claude.call("claim_comment", { commentId: f.first }));
      if (who === "human") await f.run("resolveComment", { commentId: f.first });
      else output(await f[who].call("resolve_comment", { commentId: f.first }));
      expect(await f.claimedBy()).toEqual([undefined, undefined]);
      // Codex never hears of its own.
      expect(await f.heard()).toEqual([
        "claude: claimed first",
        ...(who === "codex" ? [] : [`${who}: resolved released first`]),
      ]);
      expect(toolError(await f.codex.call("claim_comment", { commentId: f.first }))).toMatchObject({
        kind: "claim",
        reason: "comment-resolved",
      });
    },
  );

  test("in a transaction: staged writes renew it, a staged resolve ends it at the commit", async () => {
    const f = await fixture();
    output(await f.claude.call("claim_comment", { commentId: f.first }));
    const { transactionId } = output<{ transactionId: string }>(
      await f.claude.call("begin_transaction"),
    );
    f.clock.advance(TTL_MS - 1);
    output(
      await f.claude.call("set_styles", {
        nodeIds: [f.nodeId],
        style: "color: red",
        transactionId,
      }),
    );
    f.clock.advance(TTL_MS - 1);
    // A claim is live: taken while the transaction is open, with no ID.
    output(await f.claude.call("claim_comment", { commentId: f.second }));
    output(await f.claude.call("resolve_comment", { commentId: f.first, transactionId }));
    expect(await f.claimedBy()).toEqual(["claude", "claude"]);
    output(await f.claude.call("commit_transaction", { transactionId }));
    expect(await f.claimedBy()).toEqual([undefined, "claude"]);
    expect(await f.claimedBy({ unresolvedOnly: true })).toEqual(["claude"]);
    expect(await f.heard()).toEqual([
      "claude: claimed first",
      "claude: claimed second",
      "claude: resolved released first",
    ]);
  });

  test("get_comments shows no claim on a comment a transaction resolved in its copy", async () => {
    const f = await fixture();
    output(await f.claude.call("claim_comment", { commentId: f.first }));
    const { transactionId } = output<{ transactionId: string }>(
      await f.claude.call("begin_transaction"),
    );
    output(await f.claude.call("resolve_comment", { commentId: f.first, transactionId }));
    const { comments } = output<{ comments: Listed[] }>(
      await f.claude.call("get_comments", { transactionId }),
    );
    expect(comments[0]).toMatchObject({ id: f.first, resolved: true });
    expect(comments[0]).not.toHaveProperty("claimedBy");
    // The document's own is not resolved yet: still claimed.
    expect(await f.claimedBy()).toEqual(["claude", undefined]);
  });

  test("a claimed comment resolved while get_comments reads is never listed as free", async () => {
    const f = await fixture();
    output(await f.claude.call("claim_comment", { commentId: f.first }));
    let reads = 0;
    /** Resolves the comment between the two reads `get_comments` makes of the window. */
    const between = async <T>(read: () => Promise<T>): Promise<T> => {
      const result = await read();
      if (++reads === 1) await f.run("resolveComment", { commentId: f.first });
      return result;
    };
    const racing = await connect(
      {
        ...f.host,
        read: (options) => between(() => f.host.read(options)),
        claims: () => between(() => f.host.claims()),
      },
      { name: "racing" },
    );
    open.push(racing);
    const { comments } = output<{ comments: Listed[] }>(
      await racing.call("get_comments", { unresolvedOnly: true }),
    );
    expect(reads).toBe(2);
    expect(comments.map(({ id }) => id)).toEqual([f.second]);
  });

  test.each(["claim_comment", "release_comment"])(
    "%s refuses an unknown comment, and arguments that do not fit",
    async (tool) => {
      const f = await fixture();
      const refused = await Promise.all(
        ["zz", f.nodeId].map((commentId) => f.claude.call(tool, { commentId })),
      );
      for (const result of refused) {
        expect(toolError(result)).toMatchObject({
          kind: "claim",
          reason: "unknown-comment",
        });
      }
      expectSchemaRefusal(await f.claude.call(tool, {}));
      expectSchemaRefusal(await f.claude.call(tool, { commentId: f.first, extra: 1 }));
      expect(await f.heard()).toEqual([]);
    },
  );

  test("the guide says how to serve the user's comments, step by step", () => {
    const guide = buildGuide("workflow");
    const start = guide.indexOf("## Requests from the user\n");
    expect(start).toBeGreaterThan(0);
    const section = guide.slice(start, guide.indexOf("\n## ", start + 1));
    const steps = [
      "wait_for_changes",
      "get_comments",
      "claim_comment",
      "reply_to_comment",
      "resolve_comment",
    ].map((tool) => section.indexOf(`**${tool}**`));
    expect(steps).not.toContain(-1);
    expect(steps).toEqual(steps.toSorted((a, b) => a - b));
    expect(section).toContain(`${WORKING_MARK_TTL_MS / 60_000} minutes`);
  });
});
