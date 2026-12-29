import type { DocumentHost } from "../host.ts";

/** A request of an agent that the trace leaves unanswered while the human does something. */
export type OutstandingRequest = "wait" | "write";

/**
 * Resolves once the next `request` of an agent is at the document behind `host`: a
 * `wait_for_changes` that waits, or a command given to it, answered or not. Ask before it is sent.
 * It listens on `host` itself, which must be the object the MCP server calls, and on those it gives
 * for one call (`DocumentHost.during`).
 */
export function requestReached(host: DocumentHost, request: OutstandingRequest): Promise<void> {
  return new Promise((resolve) => {
    const { during } = host;
    let done = false;
    const reached = () => {
      // A host given for a call that made no such request may make one later: it is not the next.
      if (done) return;
      done = true;
      stop();
      if (during !== undefined) host.during = during;
      resolve();
    };
    const stop = listen(host, request, reached);
    if (during === undefined) return;
    host.during = (...args) => {
      const bound = during.apply(host, args);
      listen(bound, request, reached);
      return bound;
    };
  });
}

/** Calls `reached` once, as the next `request` is made to `host`; returns what stops that. */
function listen(host: DocumentHost, request: OutstandingRequest, reached: () => void): () => void {
  if (request === "wait") {
    const { waitForChanges } = host;
    host.waitForChanges = (...args) => {
      host.waitForChanges = waitForChanges;
      const outcome = waitForChanges.apply(host, args);
      reached();
      return outcome;
    };
    return () => void (host.waitForChanges = waitForChanges);
  }
  const { execute } = host;
  host.execute = (...args) => {
    host.execute = execute;
    const result = execute.apply(host, args);
    reached();
    return result as never;
  };
  return () => void (host.execute = execute);
}
