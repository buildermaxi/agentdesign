// Where the app serves its MCP. Apart from `server.ts` so the stdio bridge, which relays to it,
// bundles none of the server and its tools.

/** The port the server listens on unless the caller gives another. */
export const DEFAULT_PORT = 7431;
/** The only path the server answers. */
export const MCP_PATH = "/mcp";
