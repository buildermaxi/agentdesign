import type { ChangeSummary } from "./changes.ts";
import type { CommentId } from "./comments.ts";
import type { Document } from "./document.ts";

/** How timers run: the window's in the app, a test's own by hand. */
export type Timers = {
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

/** Agent `agent` (its self-reported name) took comment `commentId`. */
export type CommentClaim = { commentId: CommentId; agent: string };

/**
 * Why a claim was not taken or given back. `unknown-comment`: the document has no such comment.
 * `comment-resolved`: nothing is left to work on. `already-claimed`: another agent has it.
 */
export type ClaimFailureReason = "unknown-comment" | "comment-resolved" | "already-claimed";
export type ClaimResult = { ok: true } | ClaimFailure;
export type ClaimFailure =
  | { ok: false; reason: "unknown-comment" | "comment-resolved"; message: string }
  | { ok: false; reason: "already-claimed"; message: string; claimedBy: string };

/**
 * The comments agents took, so people see that someone works on their request (#202). Kept in
 * memory, outside the document: never saved, never in the history. An agent is known by its
 * self-reported name, so two clients with the same name share their claims. A claim ends on its own
 * `ttlMs` after it was taken or after its agent's last write, so a crashed agent leaves nothing
 * behind; it also ends with its comment, once resolved or deleted by anyone.
 */
export type CommentClaims = {
  /** Agent `agent` takes comment `id`, or keeps it for a whole lifetime more. */
  claim(agent: string, id: CommentId): ClaimResult;
  /** Agent `agent` gives comment `id` back. Fine when nobody has it. */
  release(agent: string, id: CommentId): ClaimResult;
  /** Agent `agent` wrote: its claims start their lifetime again. */
  touch(agent: string): void;
  /**
   * The document changed, as `summary` says: claims on a comment now resolved or gone end. Returns
   * the summary with `released` on the resolved ones (`deleted` says it for those gone).
   */
  settle(summary: ChangeSummary): ChangeSummary;
  /** The agent that has comment `id`, or `undefined`. */
  claimedBy(id: CommentId): string | undefined;
  /** Every claim, in the order they were taken. */
  entries(): CommentClaim[];
  destroy(): void;
};

export function createCommentClaims({
  doc,
  ttlMs,
  timers,
  onChange,
}: {
  /** The open document, as it changes. */
  doc: Document;
  ttlMs: number;
  timers: Timers;
  /** Called after a claim was taken, given back or expired: not for those `settle` ends. */
  onChange: (claim: CommentClaim, change: "claimed" | "released") => void;
}): CommentClaims {
  const claims = new Map<CommentId, { agent: string; timer: unknown }>();

  function expireLater(id: CommentId): unknown {
    return timers.setTimeout(() => end(id), ttlMs);
  }

  function end(id: CommentId): void {
    const claim = claims.get(id);
    if (claim === undefined) return;
    timers.clearTimeout(claim.timer);
    claims.delete(id);
    onChange({ commentId: id, agent: claim.agent }, "released");
  }

  /** Why `agent` may not act on comment `id`, if so. */
  function refusal(agent: string, id: CommentId): ClaimFailure | undefined {
    if (!Object.hasOwn(doc.comments, id)) {
      return {
        ok: false,
        reason: "unknown-comment",
        message: `\`${id}\` is not a comment of the document.`,
      };
    }
    const holder = claims.get(id)?.agent;
    if (holder === undefined || holder === agent) return undefined;
    return {
      ok: false,
      reason: "already-claimed",
      message:
        `Comment \`${id}\` is claimed by "${holder}", which is working on it: ` +
        "take another one, or wait for it to be released.",
      claimedBy: holder,
    };
  }

  return {
    claim(agent, id) {
      const refused = refusal(agent, id);
      if (refused !== undefined) return refused;
      if (doc.comments[id]!.resolved) {
        return {
          ok: false,
          reason: "comment-resolved",
          message: `Comment \`${id}\` is resolved: nothing is left to work on.`,
        };
      }
      const claim = claims.get(id);
      if (claim !== undefined) {
        timers.clearTimeout(claim.timer);
        claim.timer = expireLater(id);
        return { ok: true };
      }
      claims.set(id, { agent, timer: expireLater(id) });
      onChange({ commentId: id, agent }, "claimed");
      return { ok: true };
    },
    release(agent, id) {
      const refused = refusal(agent, id);
      if (refused !== undefined) return refused;
      end(id);
      return { ok: true };
    },
    touch(agent) {
      for (const [id, claim] of claims) {
        if (claim.agent !== agent) continue;
        timers.clearTimeout(claim.timer);
        claim.timer = expireLater(id);
      }
    },
    settle(summary) {
      const released = new Set<CommentId>();
      for (const [id, claim] of claims) {
        const comment = Object.hasOwn(doc.comments, id) ? doc.comments[id] : undefined;
        if (comment !== undefined && !comment.resolved) continue;
        timers.clearTimeout(claim.timer);
        claims.delete(id);
        if (comment !== undefined) released.add(id);
      }
      if (released.size === 0) return summary;
      return {
        ...summary,
        comments: summary.comments.map((entry) =>
          released.has(entry.id)
            ? { id: entry.id, changes: [...entry.changes, "released"] }
            : entry,
        ),
      };
    },
    claimedBy: (id) => claims.get(id)?.agent,
    entries: () => Array.from(claims, ([commentId, { agent }]) => ({ commentId, agent })),
    destroy() {
      for (const { timer } of claims.values()) timers.clearTimeout(timer);
      claims.clear();
    },
  };
}

/** The summary of a claim taken or ended on comment `id`: it touches nothing else. */
export function claimSummary(id: CommentId, change: "claimed" | "released"): ChangeSummary {
  return {
    nodes: [],
    pages: [],
    tokens: [],
    modes: false,
    comments: [{ id, changes: [change] }],
  };
}
