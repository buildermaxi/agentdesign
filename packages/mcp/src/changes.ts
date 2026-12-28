import { randomUUID } from "node:crypto";
import type { Author, ChangeSummary } from "@opendesign/core";

/** The most changes a feed keeps: a cursor older than the oldest one kept has expired. */
export const CHANGE_LOG_LIMIT = 500;
/** How long `wait_for_changes` waits by default, in milliseconds. */
export const DEFAULT_WAIT_MS = 30_000;
/**
 * The longest `wait_for_changes` may wait, well under the 60 s an MCP client gives a request by
 * default, so its answer always arrives.
 */
export const MAX_WAIT_MS = 45_000;

/**
 * Whose changes a wait reports, never the caller's own: the human's (the default), other agents',
 * or both.
 */
export type ChangeAuthors = "human" | "agents" | "all";

/** One change of the log: who made it, when (milliseconds since the epoch), and what it touched. */
export type ChangeEntry = { author: Author; time: number; summary: ChangeSummary };

export type WaitForChangesRequest = {
  /** A cursor a previous wait returned; absent, the wait starts from now. */
  since?: string;
  timeoutMs: number;
  /** Whose changes count, never `caller`'s own. */
  authors: ChangeAuthors;
  caller: Author;
  /** Aborted when the client goes away: the wait ends then, and nothing of it is kept. */
  signal?: AbortSignal;
};

/**
 * What a wait found. `cursor` is where the next wait starts. `expired`: `since` was not a cursor of
 * this feed, or older than what it keeps (another document was opened, or too much changed since),
 * so what changed in between is unknown: read the document again.
 */
export type ChangesFound = {
  ok: true;
  cursor: string;
  changes: ChangeEntry[];
  expired: boolean;
};

/**
 * `ended`: the feed's document was closed or replaced while the wait ran. A wait whose client went
 * away (`signal`) ends as at its timeout: nobody reads it.
 */
export type WaitOutcome = ChangesFound | { ok: false; reason: "ended" };

/**
 * The changes of one opened document, as the main process hears of them, in a bounded log with a
 * rising cursor. A cursor names its feed (`<feed>:<sequence>`), so a cursor of another document,
 * or of an earlier run of the app, is never read as one of this one. Waits are kept here, never in
 * the renderer: a wait holds no request to the window open.
 */
export type ChangeFeed = {
  /** The cursor after the latest change: a wait from it reports only what comes next. */
  readonly cursor: string;
  /** Adds a change, and ends the waits it answers. */
  record(author: Author, summary: ChangeSummary, time: number): void;
  /** Waits for a change that `request` counts, past its cursor, until its timeout. */
  wait(request: WaitForChangesRequest): Promise<WaitOutcome>;
  /** The document is closed or replaced: every wait ends with `ended`, and so does any later one. */
  end(): void;
  /** How many waits are pending: none is left behind by a client that went away. */
  readonly waiting: number;
};

type Waiter = { request: WaitForChangesRequest; done(outcome: WaitOutcome): void };

export type ChangeFeedOptions = {
  /** Tests only: the feed's name in its cursors (random by default) and its bound. */
  id?: string;
  limit?: number;
};

export function createChangeFeed(options: ChangeFeedOptions = {}): ChangeFeed {
  const id = options.id ?? randomUUID();
  const limit = options.limit ?? CHANGE_LOG_LIMIT;
  /** The changes kept, the oldest first; `entries[i]` has the sequence `first + i`. */
  const entries: ChangeEntry[] = [];
  let first = 1;
  let ended = false;
  const waiters = new Set<Waiter>();

  const latest = () => first + entries.length - 1;
  const cursorOf = (sequence: number) => `${id}:${sequence}`;

  /** The sequence `cursor` names in this feed, or `undefined` when it names none it can answer. */
  function sequenceOf(cursor: string): number | undefined {
    const separator = cursor.lastIndexOf(":");
    if (separator < 0 || cursor.slice(0, separator) !== id) return undefined;
    const text = cursor.slice(separator + 1);
    if (!/^(0|[1-9]\d{0,15})$/.test(text)) return undefined;
    const sequence = Number(text);
    // Older than the oldest change kept, minus one: some changes after it are gone.
    if (sequence > latest() || sequence < first - 1) return undefined;
    return sequence;
  }

  function counts(entry: ChangeEntry, request: WaitForChangesRequest): boolean {
    const { author } = entry;
    const { caller, authors } = request;
    if (author.kind === "human") return authors !== "agents";
    if (caller.kind === "agent" && caller.id === author.id) return false;
    return authors !== "human";
  }

  /** What a request finds after sequence `after` now: `undefined` when nothing counts yet. */
  function found(request: WaitForChangesRequest, after: number): ChangesFound | undefined {
    if (after < first - 1)
      return { ok: true, cursor: cursorOf(latest()), changes: [], expired: true };
    const changes = entries.slice(after - first + 1).filter((entry) => counts(entry, request));
    if (changes.length === 0) return undefined;
    return {
      ok: true,
      cursor: cursorOf(latest()),
      changes: changes.map(copyEntry),
      expired: false,
    };
  }

  return {
    get cursor() {
      return cursorOf(latest());
    },
    record(author, summary, time) {
      if (ended) return;
      const entry: ChangeEntry = { author, summary, time };
      entries.push(entry);
      if (entries.length > limit) {
        const dropped = entries.length - limit;
        entries.splice(0, dropped);
        first += dropped;
      }
      // A pending wait counted nothing before this change: only this one can end it, and the
      // changes it skipped never expire it, however many the bound drops meanwhile.
      for (const waiter of waiters) {
        if (!counts(entry, waiter.request)) continue;
        waiter.done({
          ok: true,
          cursor: cursorOf(latest()),
          changes: [copyEntry(entry)],
          expired: false,
        });
      }
    },
    wait(request) {
      if (ended) return Promise.resolve({ ok: false, reason: "ended" });
      const nothing = (): ChangesFound => ({
        ok: true,
        cursor: cursorOf(latest()),
        changes: [],
        expired: false,
      });
      if (request.signal?.aborted === true) return Promise.resolve(nothing());
      const after = request.since === undefined ? latest() : sequenceOf(request.since);
      if (after === undefined) {
        return Promise.resolve({
          ok: true,
          cursor: cursorOf(latest()),
          changes: [],
          expired: true,
        });
      }
      const now = found(request, after);
      if (now !== undefined) return Promise.resolve(now);
      if (request.timeoutMs <= 0) return Promise.resolve(nothing());
      return new Promise((resolve) => {
        const onAbort = () => waiter.done(nothing());
        const timer = setTimeout(() => waiter.done(nothing()), request.timeoutMs);
        const waiter: Waiter = {
          request,
          done(outcome) {
            // Everything the wait holds goes at once: its timer, its listener, its place.
            clearTimeout(timer);
            request.signal?.removeEventListener("abort", onAbort);
            waiters.delete(waiter);
            resolve(outcome);
          },
        };
        waiters.add(waiter);
        request.signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    end() {
      ended = true;
      for (const waiter of waiters) waiter.done({ ok: false, reason: "ended" });
    },
    get waiting() {
      return waiters.size;
    },
  };
}

function copyEntry(entry: ChangeEntry): ChangeEntry {
  return { author: entry.author, time: entry.time, summary: entry.summary };
}
