import type { Timers } from "./claims.ts";
import type { NodeId } from "./document.ts";

/**
 * How long an agent's working marks, and its claims on comments, last without a write from that
 * agent (or a new mark, or the claim asked again): a crashed agent leaves nothing behind for longer
 * than this.
 */
export const WORKING_MARK_TTL_MS = 120_000;

/**
 * The agents' working marks, in memory and outside the document, held by its host. An agent is known by its
 * self-reported name, so two clients with the same name share their marks. A mark ends on its own
 * `ttlMs` after it was set or after that agent's last write, so a crashed agent leaves nothing
 * behind.
 */
export type WorkingMarks = {
  /** The nodes agent `agent` works on, replacing its previous ones; `null` removes them. */
  set(agent: string, nodeIds: readonly NodeId[] | null): void;
  /** Agent `agent` wrote: its marks start their lifetime again. */
  touch(agent: string): void;
  /** Each agent with marks, and its nodes, in the order the agents first set them. */
  entries(): [agent: string, nodeIds: readonly NodeId[]][];
  destroy(): void;
};

export function createWorkingMarks({
  ttlMs,
  timers,
  onChange,
}: {
  ttlMs: number;
  timers: Timers;
  /** Called when marks are added, replaced or removed, expiry included. */
  onChange: () => void;
}): WorkingMarks {
  const marks = new Map<string, { nodeIds: readonly NodeId[]; timer: unknown }>();

  function expireLater(agent: string): unknown {
    return timers.setTimeout(() => {
      if (marks.delete(agent)) onChange();
    }, ttlMs);
  }

  return {
    set(agent, nodeIds) {
      const previous = marks.get(agent);
      if (previous !== undefined) timers.clearTimeout(previous.timer);
      if (nodeIds === null) {
        if (marks.delete(agent)) onChange();
        return;
      }
      marks.set(agent, { nodeIds: [...nodeIds], timer: expireLater(agent) });
      onChange();
    },
    touch(agent) {
      const mark = marks.get(agent);
      if (mark === undefined) return;
      timers.clearTimeout(mark.timer);
      mark.timer = expireLater(agent);
    },
    entries() {
      return Array.from(marks, ([agent, { nodeIds }]) => [agent, nodeIds]);
    },
    destroy() {
      for (const { timer } of marks.values()) timers.clearTimeout(timer);
      marks.clear();
    },
  };
}
