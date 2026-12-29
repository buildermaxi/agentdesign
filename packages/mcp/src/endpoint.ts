// Where the app serves its MCP. Apart from `server.ts` so the stdio bridge, which relays to it,
// bundles none of the server and its tools.

/** The port the server listens on unless the caller gives another. */
export const DEFAULT_PORT = 7431;
/** The only path the server answers. */
export const MCP_PATH = "/mcp";
/**
 * The `reason` in the `data` of the JSON-RPC error a 503 of ours carries when the request was refused
 * before anything of it ran. Named after us, so that no proxy gives it by accident: the bridge takes no
 * other 503 for a refusal (#70). Never change it: a bridge and a server of two builds do meet.
 */
export const NOT_RUN = "agentdesign-not-run";
