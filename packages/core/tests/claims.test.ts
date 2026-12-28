import { describe, expect, test } from "bun:test";
import {
  type Author,
  type CommandName,
  createCommentClaims,
  createDocument,
  createSession,
  summarizeChanges,
} from "../src/index.ts";
import { manualTimers } from "./helpers.ts";

const human: Author = { kind: "human" };
const TTL_MS = 1000;

/** A document with comments `first` and `second`, and its claims. */
function withClaims() {
  const session = createSession({ document: createDocument(), sessionSuffix: "c" });
  let time = 0;
  const run = <N extends CommandName>(name: N, input: unknown) => {
    const result = session.execute(name, input, { author: human, time: (time += 10_000) });
    if (!result.ok) throw new Error(result.message);
    return result;
  };
  const { pageId } = run("createPage", { name: "P" }).output;
  const { nodeId } = run("createArtboard", { pageId, name: "A", width: 10, height: 10 }).output;
  const first = run("addComment", { nodeId, text: "Wider" }).output.commentId;
  const second = run("addComment", { nodeId, text: "Darker" }).output.commentId;
  const clock = manualTimers();
  const events: string[] = [];
  const claims = createCommentClaims({
    doc: session.document,
    ttlMs: TTL_MS,
    timers: clock.timers,
    onChange: ({ commentId, agent }, change) =>
      events.push(`${agent} ${change} ${commentId === first ? "first" : "second"}`),
  });
  return { session, run, first, second, clock, claims, events };
}

describe("claims on comments", () => {
  test("a claim is its agent's until it gives it back; asked again, it changes nothing", () => {
    const c = withClaims();
    expect(c.claims.claim("claude", c.first)).toEqual({ ok: true });
    expect(c.claims.claim("claude", c.first)).toEqual({ ok: true });
    expect(c.claims.claimedBy(c.first)).toBe("claude");
    expect(c.claims.entries()).toEqual([{ commentId: c.first, agent: "claude" }]);
    expect(c.claims.release("claude", c.first)).toEqual({ ok: true });
    // Nobody has it now: nothing to give back.
    expect(c.claims.release("claude", c.first)).toEqual({ ok: true });
    expect(c.claims.entries()).toEqual([]);
    expect(c.events).toEqual(["claude claimed first", "claude released first"]);
    expect(c.clock.pending.size).toBe(0);
  });

  test("a second agent is refused, naming the first, and cannot release it either", () => {
    const c = withClaims();
    c.claims.claim("claude", c.first);
    const refused = {
      ok: false,
      reason: "already-claimed",
      claimedBy: "claude",
      message: expect.stringContaining('"claude"'),
    };
    expect(c.claims.claim("codex", c.first)).toEqual(refused as never);
    expect(c.claims.release("codex", c.first)).toEqual(refused as never);
    expect(c.claims.claim("codex", c.second)).toEqual({ ok: true });
    expect(c.claims.claimedBy(c.first)).toBe("claude");
    // Free again, it is the next one's.
    c.claims.release("claude", c.first);
    expect(c.claims.claim("codex", c.first)).toEqual({ ok: true });
  });

  test("a resolved or unknown comment is refused, an object's own names included", () => {
    const c = withClaims();
    c.run("resolveComment", { commentId: c.first });
    expect(c.claims.claim("claude", c.first)).toMatchObject({ reason: "comment-resolved" });
    for (const id of ["zz", "constructor"]) {
      expect(c.claims.claim("claude", id)).toMatchObject({ reason: "unknown-comment" });
      expect(c.claims.release("claude", id)).toMatchObject({ reason: "unknown-comment" });
    }
    expect(c.events).toEqual([]);
  });

  test("a claim expires without a write; its agent's writes and a new claim renew it", () => {
    const c = withClaims();
    c.claims.claim("claude", c.first);
    c.claims.claim("claude", c.second);
    c.clock.advance(TTL_MS - 1);
    c.claims.touch("claude");
    c.clock.advance(TTL_MS - 1);
    expect(c.claims.entries()).toHaveLength(2);
    c.claims.touch("codex");
    c.claims.claim("claude", c.second);
    c.clock.advance(1);
    expect(c.claims.entries()).toEqual([{ commentId: c.second, agent: "claude" }]);
    c.clock.advance(TTL_MS);
    expect(c.claims.entries()).toEqual([]);
    expect(c.events.slice(2)).toEqual(["claude released first", "claude released second"]);
  });

  test("a comment resolved by anyone is released in the same change; a reopened one is free", () => {
    const c = withClaims();
    c.claims.claim("claude", c.first);
    c.claims.claim("claude", c.second);
    const resolved = c.run("resolveComment", { commentId: c.first });
    expect(c.claims.settle(summarizeChanges(resolved.patches)).comments).toEqual([
      { id: c.first, changes: ["resolved", "released"] },
    ]);
    expect(c.claims.entries()).toEqual([{ commentId: c.second, agent: "claude" }]);
    const undone = c.session.undo();
    if (!undone.ok) throw new Error(undone.message);
    expect(c.claims.settle(summarizeChanges(undone.patches)).comments).toEqual([
      { id: c.first, changes: ["reopened"] },
    ]);
    expect(c.claims.claimedBy(c.first)).toBeUndefined();
    // Said by the change itself, not twice.
    expect(c.events).toHaveLength(2);
  });

  test("a deleted comment's claim ends, and `deleted` says it alone", () => {
    const c = withClaims();
    c.claims.claim("claude", c.first);
    const deleted = c.run("deleteComment", { commentId: c.first });
    expect(c.claims.settle(summarizeChanges(deleted.patches)).comments).toEqual([
      { id: c.first, changes: ["deleted"] },
    ]);
    expect(c.claims.entries()).toEqual([]);
    expect(c.clock.pending.size).toBe(0);
  });

  test("a change that resolves nothing claimed leaves claims and summary as they are", () => {
    const c = withClaims();
    c.claims.claim("claude", c.first);
    const summary = summarizeChanges(
      c.run("replyToComment", { commentId: c.first, text: "On it" }).patches,
    );
    expect(c.claims.settle(summary)).toBe(summary);
    expect(c.claims.claimedBy(c.first)).toBe("claude");
    c.claims.destroy();
    expect(c.clock.pending.size).toBe(0);
    expect(c.claims.entries()).toEqual([]);
  });
});
