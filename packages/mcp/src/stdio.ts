import {
  type CallToolResult,
  Client,
  type Implementation,
  ProtocolError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { CLIENT_INFO_META_KEY, Server, type Transport } from "@modelcontextprotocol/server";
import {
  type StdioServerHandle,
  StdioServerTransport,
  serveStdio,
} from "@modelcontextprotocol/server/stdio";
import { BUILD_VERSION, isInFront, readRefusal } from "@opendesign/core";
import { DEFAULT_PORT, MCP_PATH, NOT_RUN } from "./endpoint.ts";
import { redactedIn, redactor, shown } from "./redact.ts";
import type { ToolError } from "./tools.ts";

/** The app's endpoint unless the bridge is given another. */
export const DEFAULT_MCP_URL = `http://127.0.0.1:${DEFAULT_PORT}${MCP_PATH}`;

/** How often the bridge looks for the app once it has refused an agent the tool list. */
export const APP_RETRY_MS = 1000;

/** How long the bridge waits for the app to answer its opening exchange. */
export const APP_OPEN_TIMEOUT_MS = 5000;

/**
 * A backstop only: the agent's own time limit and cancellation govern a relayed request, and the
 * app bounds its own work.
 */
const RELAY_TIMEOUT_MS = 60 * 60_000;

/** How long the bridge waits, once its agent is gone, for the app to roll back its transactions. */
export const ROLLBACK_ON_CLOSE_TIMEOUT_MS = 2000;

/** The JSON-RPC error code of a request other than a tool call that could not be relayed. */
export const RELAY_FAILED_CODE = -32000;

/**
 * The largest message the bridge reads from the agent, well above what the app accepts in one
 * request (4 MiB): a larger request reaches the app, which refuses it with an answer the agent
 * gets, rather than closing the connection as the SDK's default limit (10 MiB) does.
 */
export const STDIO_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/**
 * The bridge's own name: its `serverInfo` in the opening exchange, and its client's name toward the
 * app (overridden on every tool call by the agent's). Never an author.
 */
const BRIDGE_INFO: Implementation = { name: "agentdesign-stdio", version: BUILD_VERSION };

const isHere = ({ hostname }: URL) => hostname === "127.0.0.1" || hostname === "localhost";

/** What `cause` says, which may quote the address. */
function said(url: URL, cause: unknown): string {
  const redact = redactor(url);
  const { message } = asError(cause);
  const answer = answerOf(cause)?.trim() ?? "";
  // The SDK quotes it, but at the opening.
  if (answer === "" || message.includes(answer)) return redact(message);
  // Cut once it is redacted: half a secret would not be known.
  return `${redact(message)} It answered: ${redact(answer).slice(0, MAX_ANSWER_SAID)}`;
}
const MAX_ANSWER_SAID = 500;

/** What was answered in place of what was asked, when it is known. */
function answerOf(cause: unknown): string | undefined {
  if (cause instanceof NotTheServer) return cause.body;
  const text = cause instanceof SdkHttpError ? cause.data.text : undefined;
  return typeof text === "string" ? text : undefined;
}

function withoutSecrets(url: URL, { code, message, data }: ProtocolError): ProtocolError {
  const redact = redactor(url);
  return ProtocolError.fromError(code, redact(message), redactedIn(data, redact));
}

/** What has to run for `url` to answer. */
const whatToStart = (url: URL) =>
  isHere(url)
    ? "start the agentdesign app (or the `agentdesign serve` they use in its place)"
    : `have the agentdesign server at ${url.origin} started, by its owner`;

/**
 * The instructions of a bridge that opened while nothing answered at `url`. An agent keeps them for
 * its whole session, so they say that they are of its start, and where the current ones are (#20).
 */
export const notRunningInstructions = (url: URL) =>
  [
    `When this session started, agentdesign did not answer at ${shown(url)}: it has no tools yet. This text is of that moment, and stays the same once agentdesign runs.`,
    `1. Ask the user to ${whatToStart(url)}.`,
    "2. List the tools again: your client is told once they are there.",
    "3. Call get_guide first: it has how to work here. With `access`, it has the instructions this text would have held.",
    "If the list stays empty once agentdesign runs, ask the user to restart this session.",
  ].join("\n");

/** The same when something answered at `url`, and refused: the access, not the start, is to fix. */
const refusedInstructions = (url: URL, cause: unknown) =>
  [
    `When this session started, agentdesign at ${shown(url)} refused the connection (HTTP ${statusOf(cause)}): it gave no tools. This text is of that moment.`,
    `1. Tell the user. ${whyRefused(cause) ?? "The server's owner finds why in its log."}`,
    "2. Then list the tools again, and call get_guide first: it has how to work here, and with `access` what you may do.",
    "If there are still none, ask the user to restart this session.",
  ].join("\n");

const IN_FRONT =
  "Something in front of the server refuses this connection, or asks for a sign-in or a check of its own, which an agent cannot pass: the server's owner removes it, as agentdesign asks for the token itself.";

const NOT_THE_SERVER =
  "What answers there is not the agentdesign server: the address is another one's, or a page is in front of it. The server's owner finds which.";

/** What an agent can tell of a refusal of its access. */
function whyRefused(cause: unknown): string | undefined {
  if (isFromInFront(cause)) return IN_FRONT;
  return cause instanceof NotTheServer ? NOT_THE_SERVER : WHY_REFUSED[statusOf(cause) ?? 0];
}

/** Whether another sign-in page refused, before the headers were given or since. */
function isFromInFront(cause: unknown): boolean {
  // With no text kept, only a redirect says it.
  return isInFront(statusOf(cause) ?? 0, answerOf(cause) ?? NO_WORDS);
}
/** A refusal in the server's form, for one whose own text is not known. */
const NO_WORDS = JSON.stringify({ jsonrpc: "2.0", error: { message: "" } });

const WHY_REFUSED: Readonly<Record<number, string>> = {
  401: "Its token is missing, wrong or ended: the server's owner gives another, and the session is restarted with it.",
  403: "What stands before the server, or the server itself, does not let this connection in.",
  404: "There is no MCP at this address. A server has one for every project, at its `/mcp`: the user sets that URL, with the same token.",
};

export type BridgeOptions = {
  /** The app's MCP endpoint. Defaults to `DEFAULT_MCP_URL`. */
  url?: string;
  /** Sent with each request, for a server elsewhere: the agent's token (`Authorization`). */
  headers?: Readonly<Record<string, string>>;
  /** Defaults to the process's stdin and stdout. */
  transport?: Transport;
  /**
   * Out-of-band failures, for a log: never written to the agent. One may quote the address with its
   * secrets, which `redactor` takes out.
   */
  onerror?: (error: Error) => void;
};

/**
 * Serves MCP over stdio and relays it to the HTTP server of the open app (`agentdesign mcp`). The
 * tool list, the prompts, the instructions and every result are the app's, passed through: the
 * bridge has no tool of its own. Each tool call reaches the app under the name the agent declared (on its
 * `initialize`, or on the request's own envelope), so its writes are its own in the history.
 *
 * The bridge never needs the app to start or to stay up: while the app cannot be reached, the
 * opening exchange gets `notRunningInstructions`, `tools/list` and `prompts/list` an empty list (an
 * error there makes some agents show a broken server), `prompts/get` a JSON-RPC error
 * (`RELAY_FAILED_CODE`) and a tool call an error result (`host`, `app-not-running`), both saying to
 * start agentdesign. A call whose reply was lost (the app went away while it ran) gets
 * `outcome-unknown` instead: it may have been done. An agent given an empty list is sent that list's `list_changed` notification
 * once the app answers again. A request the app refuses at the HTTP level (too large, say) gets an
 * error result (`host`, `request-refused`) for a tool call, a JSON-RPC error for the others.
 */
export function serveBridge(options: BridgeOptions = {}): StdioServerHandle {
  const url = new URL(options.url ?? DEFAULT_MCP_URL);
  const onerror = options.onerror ?? (() => {});
  const transport =
    options.transport ??
    new StdioServerTransport(process.stdin, process.stdout, {
      maxBufferSize: STDIO_MAX_MESSAGE_BYTES,
    });
  return serveStdio(() => createBridgeServer(url, options.headers, onerror), {
    transport,
    onerror,
  });
}

/** One agent connection: a server on its side, and a client of the app on the other. */
async function createBridgeServer(
  url: URL,
  headers: BridgeOptions["headers"],
  onerror: (error: Error) => void,
): Promise<Server> {
  const app = createAppConnection(url, headers, onerror);
  const instructions = await app.connect().then(instructionsOf, (cause: unknown) => {
    const { reason } = relayFailure(url, cause);
    return reason === "request-refused"
      ? refusedInstructions(url, cause)
      : notRunningInstructions(url);
  });
  const server = new Server(BRIDGE_INFO, {
    capabilities: { tools: { listChanged: true }, prompts: { listChanged: true } },
    ...(instructions === undefined ? {} : { instructions }),
  });

  const failed = (error: unknown) => onerror(asError(error));
  /** The lists the agent was given empty, the app being down: it holds nothing of them. */
  const owed = new Set<"tools" | "prompts">();
  let watch: ReturnType<typeof setInterval> | undefined;
  const stopWatching = () => {
    clearInterval(watch);
    watch = undefined;
  };
  /** An agent given an empty list is told when the app answers again. */
  const watchForApp = (list: "tools" | "prompts") => {
    owed.add(list);
    if (watch !== undefined) return;
    watch = setInterval(() => {
      app.connect().then(
        () => {
          if (watch === undefined) return;
          stopWatching();
          if (owed.has("tools")) server.sendToolListChanged().catch(failed);
          if (owed.has("prompts")) server.sendPromptListChanged().catch(failed);
          owed.clear();
        },
        () => {},
      );
    }, APP_RETRY_MS);
    // A bridge whose agent is gone exits: the watch never keeps it alive.
    watch.unref();
  };
  /** The agent has `list` now: it needs no notice of it when the watch sees the app. */
  const settle = (list: "tools" | "prompts") => {
    owed.delete(list);
    if (owed.size === 0) stopWatching();
  };

  server.setRequestHandler("tools/list", async (request, ctx) => {
    const cursor = request.params?.cursor;
    const relayed = await relay(app, url, ctx.mcpReq.signal, (client, options) =>
      client.listTools(cursor === undefined ? {} : { cursor }, options),
    );
    if (!relayed.ok) {
      if (relayed.failure.reason === "request-refused") throw relayError(relayed.failure);
      watchForApp("tools");
      return { tools: [] };
    }
    settle("tools");
    const { tools, nextCursor } = relayed.value;
    return { tools, ...(nextCursor === undefined ? {} : { nextCursor }) };
  });

  server.setRequestHandler("prompts/list", async (request, ctx) => {
    const cursor = request.params?.cursor;
    const relayed = await relay(app, url, ctx.mcpReq.signal, (client, options) =>
      client.listPrompts(cursor === undefined ? {} : { cursor }, options),
    );
    if (!relayed.ok) {
      if (relayed.failure.reason === "request-refused") throw relayError(relayed.failure);
      watchForApp("prompts");
      return { prompts: [] };
    }
    settle("prompts");
    const { prompts, nextCursor } = relayed.value;
    return { prompts, ...(nextCursor === undefined ? {} : { nextCursor }) };
  });

  server.setRequestHandler("prompts/get", async (request, ctx) => {
    const { name, arguments: args } = request.params;
    const relayed = await relay(app, url, ctx.mcpReq.signal, (client, options) =>
      client.getPrompt({ name, ...(args === undefined ? {} : { arguments: args }) }, options),
    );
    if (!relayed.ok) throw relayError(relayed.failure);
    const { description, messages } = relayed.value;
    return { messages, ...(description === undefined ? {} : { description }) };
  });

  /**
   * The transactions this agent began through the bridge and did not end, with the identity it
   * began each under: rolled back when the agent goes away (#73). Only these: a client with the
   * same name elsewhere keeps its own.
   */
  const begun: Begun = new Map();

  server.setRequestHandler("tools/call", async (request, ctx) => {
    const { name, arguments: args } = request.params;
    // An agent that declared no name stays nameless: the app authors its writes as it would
    // over HTTP, never as the bridge.
    const meta = { [CLIENT_INFO_META_KEY]: agentInfo(ctx.mcpReq.envelope, server) };
    const relayed = await relay(app, url, ctx.mcpReq.signal, (client, options) =>
      client.callTool(
        { name, ...(args === undefined ? {} : { arguments: args }), _meta: meta },
        options,
      ),
    );
    if (!relayed.ok) return failureResult(callFailure(url, relayed.failure));
    trackTransaction(begun, name, args, relayed.value, meta);
    return server.projectCallToolResult(relayed.value, undefined);
  });

  // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's only close hook
  server.onclose = () => {
    stopWatching();
    void rollBackBegun(app, begun, headers !== undefined).finally(() => app.close());
  };
  return server;
}

/**
 * The app's, and which build is which when the bridge is of another: its `serverInfo` is all an agent
 * sees of the two. They may well work together.
 */
function instructionsOf(app: Client): string | undefined {
  const own = app.getInstructions();
  const version = app.getServerVersion()?.version;
  if (version === undefined || version === BUILD_VERSION) return own;
  const builds = `This bridge is agentdesign ${BUILD_VERSION}, and the server it relays to is ${version}.`;
  return own === undefined ? builds : `${own}\n${builds}`;
}

/** The transactions the agent has open, by their ID: what each was begun with. */
type Begun = Map<string, { meta: Record<string, unknown>; file: unknown }>;

/** Keeps `begun` up to date with a tool call relayed to the app and its result. */
function trackTransaction(
  begun: Begun,
  name: string,
  args: Record<string, unknown> | undefined,
  result: unknown,
  meta: Record<string, unknown>,
): void {
  const { isError, structuredContent } = (result ?? {}) as {
    isError?: unknown;
    structuredContent?: unknown;
  };
  if (isError === true || typeof structuredContent !== "object" || structuredContent === null) {
    return;
  }
  const { transactionId } = structuredContent as { transactionId?: unknown };
  if (name === "begin_transaction" && typeof transactionId === "string") {
    begun.set(transactionId, { meta, file: args?.file });
  } else if (name === "rollback_transaction" && typeof transactionId === "string") {
    begun.delete(transactionId);
  } else if (name === "commit_transaction" && typeof args?.transactionId === "string") {
    begun.delete(args.transactionId);
  }
}

/**
 * Rolls back, in the app, the transactions the agent began through the bridge and left open: its
 * process is gone. Best effort, briefly: a bridge killed outright sends nothing, and the app ends
 * them after their idle time. A server elsewhere is told the design of each: it guesses none.
 */
async function rollBackBegun(app: AppConnection, begun: Begun, elsewhere: boolean): Promise<void> {
  if (begun.size === 0) return;
  let client: Client;
  try {
    client = await app.connect();
  } catch {
    return;
  }
  await Promise.allSettled(
    [...begun].map(([transactionId, { meta, file }]) =>
      client.callTool(
        {
          name: "rollback_transaction",
          arguments: { transactionId, ...(elsewhere ? { file } : {}) },
          _meta: meta,
        },
        { timeout: ROLLBACK_ON_CLOSE_TIMEOUT_MS },
      ),
    ),
  );
}

/** The agent's declared identity: on the request's envelope, or on its `initialize`. */
function agentInfo(envelope: unknown, server: Server): Implementation | undefined {
  if (typeof envelope === "object" && envelope !== null) {
    const info: unknown = (envelope as Record<string, unknown>)[CLIENT_INFO_META_KEY];
    if (isImplementation(info)) return info;
  }
  // A 2025-era agent declares itself once, on `initialize`, which this accessor keeps.
  return server.getClientVersion();
}

function isImplementation(value: unknown): value is Implementation {
  if (typeof value !== "object" || value === null) return false;
  const { name, version } = value as Record<string, unknown>;
  return typeof name === "string" && name !== "" && typeof version === "string";
}

/** Something else answered in place of the server, and was not given the headers. */
class NotTheServer extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {
    super("no header was sent to it.");
    this.status = status;
    this.body = body;
  }
}

/**
 * Throws `NotTheServer` when another program answers at `url`, such as a sign-in page in front of it:
 * asked without the headers, which hold the agent's token, the server alone refuses in its own words.
 */
async function lookAhead(url: URL): Promise<void> {
  const signal = AbortSignal.timeout(APP_OPEN_TIMEOUT_MS);
  // Without what the address may hold of a secret either.
  const bare = url.origin + url.pathname;
  const answer = await fetch(bare, { redirect: "manual", signal });
  const body = await answer.text();
  if (isInFront(answer.status, body) || readRefusal(body) === undefined) {
    throw new NotTheServer(answer.status, body);
  }
}

type AppConnection = {
  /** The app's client, connected first if it is not yet. Rejects while the app cannot be reached. */
  connect(): Promise<Client>;
  /**
   * Forgets `client` if it is still the connection: the next request connects again, to whatever
   * app then answers. The requests in flight on it finish on their own, and a newer connection is
   * kept.
   */
  reset(client: Client): void;
  close(): Promise<void>;
};

function createAppConnection(
  url: URL,
  headers: BridgeOptions["headers"],
  onerror: (error: Error) => void,
): AppConnection {
  let current: Promise<Client> | undefined;
  let connected: Client | undefined;
  return {
    connect() {
      if (current !== undefined) return current;
      const client = new Client(BRIDGE_INFO, {
        versionNegotiation: { mode: "auto" },
        logger: STDERR_LOGGER,
      });
      // oxlint-disable-next-line unicorn/prefer-add-event-listener -- the SDK's only error hook
      client.onerror = onerror;
      const connecting = (headers === undefined ? Promise.resolve() : lookAhead(url))
        .then(() =>
          client.connect(
            new StreamableHTTPClientTransport(
              url,
              // Nor to where a redirect leads.
              headers === undefined ? {} : { requestInit: { headers, redirect: "manual" } },
            ),
            { timeout: APP_OPEN_TIMEOUT_MS },
          ),
        )
        .then(() => {
          if (current === connecting) connected = client;
          return client;
        });
      current = connecting;
      connecting.catch(() => {
        if (current === connecting) current = undefined;
      });
      return connecting;
    },
    reset(client) {
      if (connected !== client) return;
      current = undefined;
      connected = undefined;
    },
    async close() {
      const previous = current;
      current = undefined;
      connected = undefined;
      await previous?.then((client) => client.close()).catch(() => {});
    },
  };
}

/** Why a request was not relayed, and the message that tells the agent what to do. */
type RelayFailure = {
  reason: "app-not-running" | "request-refused" | "outcome-unknown";
  message: string;
  /** The app was reached, and stopped answering before its reply: it may have done what was asked. */
  replyLost?: true;
};

type Relayed<T> = { ok: true; value: T } | { ok: false; failure: RelayFailure };

/**
 * Runs `request` on the app's client. A JSON-RPC error from the app is the agent's, rethrown as it
 * is, but for the secrets of the address: it may be a proxy's. An HTTP refusal (a status, such as 413 for a request too large) comes from an app
 * that runs: the connection stays, unless it is of a sign-in page in front of it, which the next request
 * is not to be given to. Any other failure, an error of the server or of a proxy in its
 * place included, is as an app that cannot be reached, and the next request connects again.
 */
async function relay<T>(
  app: AppConnection,
  url: URL,
  signal: AbortSignal,
  request: (client: Client, options: { signal: AbortSignal; timeout: number }) => Promise<T>,
): Promise<Relayed<T>> {
  let client: Client;
  try {
    client = await app.connect();
  } catch (cause) {
    return { ok: false, failure: relayFailure(url, cause) };
  }
  try {
    return { ok: true, value: await request(client, { signal, timeout: RELAY_TIMEOUT_MS }) };
  } catch (error) {
    // The agent cancelled: nothing reads the answer, and the app is not at fault.
    if (signal.aborted) throw error;
    if (error instanceof ProtocolError) throw withoutSecrets(url, error);
    const failure = relayFailure(url, error);
    if (failure.reason === "app-not-running") {
      app.reset(client);
      if (!neverSent(error)) failure.replyLost = true;
    } else if (isFromInFront(error)) app.reset(client);
    return { ok: false, failure };
  }
}

const statusOf = (cause: unknown) =>
  cause instanceof SdkHttpError || cause instanceof NotTheServer ? cause.status : undefined;

/**
 * Whether the request was refused before anything was done. An error of the server, or of a proxy in
 * its place, does not say so: the call may have been made. Only a 503 with the mark of `agentdesign
 * serve --remote` does (`NOT_RUN`), which it answers as it stops, in place of the call.
 */
function isRefusal(cause: unknown): cause is SdkHttpError | NotTheServer {
  const status = statusOf(cause);
  if (status === undefined || status < 500) return status !== undefined;
  if (cause instanceof NotTheServer) return false;
  // At the opening, there is no call to tell about: a server that stops is as one not up yet.
  if ((cause as SdkHttpError).code === SdkErrorCode.EraNegotiationFailed) return false;
  return status === 503 && isMarkedNotRun((cause as SdkHttpError).data.text);
}

/** Whether `body` is the server's own error, whole, with `NOT_RUN`. A server of 0.1.0 gives none. */
function isMarkedNotRun(body: unknown): boolean {
  if (typeof body !== "string") return false;
  let answer: unknown;
  try {
    answer = JSON.parse(body);
  } catch {
    return false;
  }
  const { jsonrpc, id, error } = (answer ?? {}) as Record<string, unknown>;
  const { code, message, data } = (error ?? {}) as Record<string, unknown>;
  return (
    jsonrpc === "2.0" &&
    // Refused before it was read: it answers no request by its number.
    id === null &&
    typeof code === "number" &&
    typeof message === "string" &&
    ((data ?? {}) as Record<string, unknown>).reason === NOT_RUN
  );
}

function relayFailure(url: URL, cause: unknown): RelayFailure {
  if (isRefusal(cause)) {
    const why = whyRefused(cause);
    return {
      reason: "request-refused",
      message:
        `agentdesign at ${shown(url)} refused the request (HTTP ${cause.status}): ${said(url, cause)}` +
        (why === undefined ? "" : ` ${why} Do not send it again before that.`),
    };
  }
  return { reason: "app-not-running", message: notRunningMessage(url, cause) };
}

/**
 * `failure` as a tool call's answer. A call whose reply was lost may have changed the document and
 * its file: told as such, never as an app to start and call again (#263).
 */
function callFailure(url: URL, failure: RelayFailure): RelayFailure {
  if (failure.replyLost !== true) return failure;
  return {
    reason: "outcome-unknown",
    message:
      `agentdesign at ${shown(url)} stopped answering while this call ran: what it asks may or may ` +
      "not have been done. Do not make a change again before you know: once agentdesign runs, open " +
      "the file with open_file and read it.",
  };
}

/** The codes of a connection that was never made, in Node and in Bun. */
const NOT_CONNECTED: ReadonlySet<unknown> = new Set(["ECONNREFUSED", "ConnectionRefused"]);

/** Whether `error` says that the request never left: the app cannot have done it. */
function neverSent(error: unknown): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (NOT_CONNECTED.has((cause as { code?: unknown }).code)) return true;
  }
  return false;
}

function notRunningMessage(url: URL, cause: unknown): string {
  return (
    `agentdesign is not running, or does not answer at ${shown(url)}: ${whatToStart(url)}, ` +
    `then try again. (${said(url, cause)})`
  );
}

function relayError({ message }: RelayFailure): ProtocolError {
  return new ProtocolError(RELAY_FAILED_CODE, message);
}

function failureResult({ reason, message }: RelayFailure): CallToolResult {
  const error: ToolError = { kind: "host", reason, message };
  const body = { error };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
  };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** The SDK's diagnostics, on stderr: stdout carries protocol messages only. */
const STDERR_LOGGER = {
  debug: (...args: unknown[]) => console.error(...args),
  warn: (...args: unknown[]) => console.error(...args),
};
