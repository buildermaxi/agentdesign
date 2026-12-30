// `agentdesign mcp`: the stdio bridge an agent launches, which relays MCP to the HTTP server of the open
// app, or of `agentdesign serve`. A Node entry: `scripts/build.ts` bundles it into `dist/mcp.mjs`.

import { readFileSync } from "node:fs";
import { format, parseArgs } from "node:util";
import { redactor } from "./redact.ts";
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
const toStderr = console.error.bind(console);
/** Takes the secrets of the server's address out of all that is logged, once there is an address. */
let redact = (text: string) => text;
const logged = (...args: unknown[]) => toStderr(redact(format(...args)));
console.log = logged;
console.info = logged;
console.debug = logged;
console.warn = logged;
console.error = logged;

function log(message: string): void {
  console.error(`agentdesign mcp: ${message}`);
}

/** Why the command line was not understood, never with what it holds, which may be an address. */
function whyNotRead(error: unknown): string {
  switch ((error as { code?: unknown } | null)?.code) {
    case "ERR_PARSE_ARGS_UNKNOWN_OPTION":
      return "An option is not one of these.";
    case "ERR_PARSE_ARGS_INVALID_OPTION_VALUE":
      return "An option has no value, or one it does not take.";
    case "ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL":
      return "An argument is not one of an option: the address goes after --url.";
    default:
      return "The command line could not be read.";
  }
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
    log(whyNotRead(error));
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
    // Not quoted: it may hold a login or a token, and cannot be told apart.
    log(`--url must be an HTTP URL, such as ${DEFAULT_MCP_URL}: the one given is not.`);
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

/** What the guide of 0.2.0 had one write there for Cloudflare Access: a secret nobody asks for now. */
const SERVICE_TOKEN = /^cf-access-client-(?:id|secret)$/i;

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
    if (SERVICE_TOKEN.test(name)) {
      log(`${path}: line ${index + 1} is of Cloudflare Access, which is not supported: not sent.`);
      continue;
    }
    headers[name] = value;
  }
  return headers;
}

const target = endpoint();
if (target !== undefined) {
  redact = redactor(new URL(target.url));
  // Whatever goes wrong while relaying is logged and the bridge keeps serving: an agent shows a
  // server whose process ended as broken, with nothing the user can act on.
  process.on("uncaughtException", (error) => log(`unexpected error: ${error.stack ?? error}`));
  process.on("unhandledRejection", (reason) => log(`unexpected rejection: ${String(reason)}`));
  serveBridge({ ...target, onerror: (error) => log(error.message) });
}
