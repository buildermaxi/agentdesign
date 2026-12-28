import type { DocumentHost } from "../host.ts";

/** A request of an agent that the trace leaves unanswered while the human does something. */
export type OutstandingRequest = "wait" | "write";

/**
 * Resolves once the next `request` of an agent is at the document behind `host`: a
 * `wait_for_changes` that waits, or a command given to it, answered or not. Ask before it is sent.
 * It listens on `host` itself, which must be the object the MCP server calls.
 */
export function requestReached(host: DocumentHost, request: OutstandingRequest): Promise<void> {
  return new Promise((resolve) => {
    if (request === "wait") {
      const { waitForChanges } = host;
      host.waitForChanges = (...args) => {
        host.waitForChanges = waitForChanges;
        const outcome = waitForChanges.apply(host, args);
        resolve();
        return outcome;
      };
      return;
    }
    const { execute } = host;
    host.execute = (...args) => {
      host.execute = execute;
      const result = execute.apply(host, args);
      resolve();
      return result as never;
    };
  });
}
