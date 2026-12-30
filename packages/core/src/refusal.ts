/**
 * What an agentdesign server says as it refuses a request (`serve-remote.ts`), in the form an MCP client
 * reads; `undefined` for the answer of any other program. A sign-in page in front of the server answers
 * in its place, and is told from it by this alone: no credential goes to what does not answer so.
 */
export function readRefusal(body: string): string | undefined {
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    return undefined;
  }
  const { jsonrpc, error } = (answer ?? {}) as Record<string, unknown>;
  const { message } = (error ?? {}) as Record<string, unknown>;
  return jsonrpc === "2.0" && typeof message === "string" ? message : undefined;
}

/**
 * Whether an answer is that of something in front of the server, which asks for its own sign-in: it
 * sends elsewhere, or refuses in words that are not the server's.
 */
export const isInFront = (status: number, body: string): boolean =>
  (status >= 300 && status < 400) ||
  ((status === 401 || status === 403) && readRefusal(body) === undefined);
