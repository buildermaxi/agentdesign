// `agentdesign mcp`: the stdio bridge an agent launches, which relays MCP to the HTTP server of the open
// app, or of `agentdesign serve`. A Node entry: `scripts/build.ts` bundles it into `dist/mcp.mjs`.

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { DEFAULT_MCP_URL, serveBridge } from "./stdio.ts";

const USAGE = `Usage: agentdesign mcp [--url <url>] [--headers <file>]

Serves MCP over stdio, for a client that takes no address, and relays it to agentdesign: the app that
is open, or \`agentdesign serve\`. It may start before them, and starts neither.
  --url <url>  The MCP address there (default ${DEFAULT_MCP_URL}).
  --headers <file>
               What is sent with each request, one "Name: value" a line: the token of a
               server elsewhere, as "Authorization: Bearer <token>". Only over https.`;

// stdout carries protocol messages only: whatever logs, from here or from a dependency, goes to
// stderr.
console.log = console.error;
console.info = console.error;
console.debug = console.error;

function log(message: string): void {
  console.error(`agentdesign mcp: ${message}`);
}

/** The endpoint to relay to, or `undefined` once the command line has been answered on stderr. */
function endpoint(): { url: string; headers?: Record<string, string> } | undefined {
  let values: { url?: string; headers?: string; help?: boolean };
  try {
    ({ values } = parseArgs({
      options: {
        url: { type: "string" },
        headers: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
      strict: true,
    }));
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    console.error(USAGE);
    process.exitCode = 2;
    return undefined;
  }
  if (values.help === true) {
    console.error(USAGE);
    return undefined;
  }
  const url = values.url ?? DEFAULT_MCP_URL;
  const parsed = URL.canParse(url) ? new URL(url) : undefined;
  if (parsed?.protocol !== "http:" && parsed?.protocol !== "https:") {
    log(`--url must be an HTTP URL, such as ${DEFAULT_MCP_URL}; got ${url}.`);
    console.error(USAGE);
    process.exitCode = 2;
    return undefined;
  }
  if (values.headers === undefined) return { url };
  const here = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  const read =
    parsed.protocol === "https:" || here
      ? readHeadersFile(values.headers)
      : "--headers needs an https URL: what it holds would be sent in clear.";
  if (typeof read !== "string") return { url, headers: read };
  log(read);
  process.exitCode = 2;
  return undefined;
}

/** The headers in the file at `path`, or why there are none: never with a value. */
function readHeadersFile(path: string): Record<string, string> | string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    return `--headers could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  const headers: Record<string, string> = {};
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    const [, name, value] = /^([\w-]+):[ \t]*([\x20-\x7e]*[\x21-\x7e])[ \t]*$/.exec(line) ?? [];
    if (name === undefined || value === undefined) {
      return `${path}: line ${index + 1} is not "Name: value".`;
    }
    headers[name] = value;
  }
  return headers;
}

const target = endpoint();
if (target !== undefined) {
  // Whatever goes wrong while relaying is logged and the bridge keeps serving: an agent shows a
  // server whose process ended as broken, with nothing the user can act on.
  process.on("uncaughtException", (error) => log(`unexpected error: ${error.stack ?? error}`));
  process.on("unhandledRejection", (reason) => log(`unexpected rejection: ${String(reason)}`));
  serveBridge({ ...target, onerror: (error) => log(error.message) });
}
