import { createServer, type IncomingMessage, type ServerResponse, STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";
import { BUILD_VERSION } from "@opendesign/core";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { DEFAULT_PORT, MCP_PATH, NOT_RUN } from "./endpoint.ts";
import { type CallObserver, observeCalls } from "./calls.ts";
import { type Connection, connectionOf, type Place } from "./connection.ts";
import { serverInstructions } from "./instructions.ts";
import { type Projects, registerProjectTools } from "./projects.ts";
import { registerPrompts } from "./prompts.ts";
import { registerTools, type ToolServices, type VerifiedCaller } from "./tools.ts";

export { DEFAULT_PORT, MCP_PATH, NOT_RUN };
/** The only address the server listens on. */
const LOOPBACK = "127.0.0.1";

const SERVER_INFO = { name: "agentdesign", version: BUILD_VERSION };

export type McpServerOptions = {
  /** Told of every tool call. */
  onCall?: CallObserver | undefined;
  /** Who calls, when the host verified it. */
  caller?: VerifiedCaller;
  /** What this host tells its clients in the instructions, after what every one does. */
  notes?: string;
  /** What the connection reaches, told by `get_guide` with `access`. */
  place?: Place;
};

/**
 * A new MCP server instance with the tool set, every tool reaching the app through `services`, and
 * the prompts.
 */
export function createMcpServer(services: ToolServices, options: McpServerOptions = {}): McpServer {
  const { onCall, caller, notes, place } = options;
  const connection = connectionOf(services, caller, { notes, place });
  const server = new McpServer(SERVER_INFO, { instructions: serverInstructions(connection) });
  const watcherOf = onCall === undefined ? undefined : observeCalls(server, onCall, caller);
  registerTools(server, services, connection, { watcherOf, caller });
  registerPrompts(server, connection);
  return server;
}

/**
 * The same for a server of several projects, `caller` being who the host verified (#123). What it is served
 * is what it may do in at least one of them, as asked now: a server is made for each request.
 */
export function createProjectsServer(
  projects: Projects,
  { id, allowed, notes }: { id: string; allowed(): boolean; notes(writes: boolean): string },
): McpServer {
  const reachable = projects.list();
  const caller = { id, allowed, writes: reachable.some(({ writes }) => writes) };
  const connection: Connection = {
    writes: caller.writes,
    references: true,
    services: projects.serves,
    place: { kind: "server", projects: reachable },
    caller: id,
    notes: notes(caller.writes),
  };
  const server = new McpServer(SERVER_INFO, { instructions: serverInstructions(connection) });
  registerProjectTools(server, projects, connection, caller);
  registerPrompts(server, connection);
  return server;
}

/** The MCP over HTTP, for a host that decides itself who reaches it. */
export type McpEndpoint<Caller> = {
  /**
   * Answers one request, which the host let in for `caller`. `body`: its JSON, for a host that read
   * it already. Else it is read here, 4 MiB at most.
   */
  handle(req: IncomingMessage, res: ServerResponse, caller: Caller, body?: unknown): Promise<void>;
  /** Ends the requests running. */
  close(): Promise<void>;
};

/**
 * The endpoint of the servers `serverFor` makes: one for each request (the SDK's per-request model),
 * so no two clients share one.
 */
export function createMcpEndpoint<Caller>(
  serverFor: (caller: Caller) => McpServer,
): McpEndpoint<Caller> {
  // The one thing the SDK carries from a request to its server: never what a client sent.
  const mcp = createMcpHandler((ctx) => serverFor(ctx.authInfo?.extra?.caller as Caller));
  const handle = toNodeHandler(mcp);
  return {
    handle(req, res, caller, body) {
      const auth = { token: "", clientId: "", scopes: [], extra: { caller } };
      return handle(Object.assign(req, { auth }), res, body);
    },
    close: () => mcp.close(),
  };
}

/**
 * What else a host serves on the same port, behind the same checks of `Host` and `Origin`, but for
 * one: a page it serves may ask it for more, so its own origin is accepted there (#266). The MCP
 * endpoint still refuses that page.
 */
export type HttpMount = {
  /** Whether the requests to `path`, its query left out, are for it. */
  serves(path: string): boolean;
  request(req: IncomingMessage, res: ServerResponse): void;
  /** A request to open a WebSocket. */
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void;
  /** Ends what is open. */
  close(): Promise<void>;
};

export type StartMcpServerOptions = {
  services: ToolServices;
  /** Defaults to `DEFAULT_PORT`. `0` lets the system pick a free port (tests). */
  port?: number;
  /**
   * Exact `Origin` values allowed, e.g. `http://localhost:6274`. Empty by default: a request that
   * carries an `Origin` header, `null` included, is refused.
   */
  allowedOrigins?: readonly string[];
  /** Told of every tool call the server gets. */
  onCall?: CallObserver;
  mount?: HttpMount;
  place?: Place;
};

export type RunningMcpServer = {
  /** The endpoint, e.g. `http://127.0.0.1:7431/mcp`. */
  url: string;
  /** Stops accepting requests, ends the open ones and frees the port. */
  close(): Promise<void>;
};

export type StartMcpServerFailure = {
  ok: false;
  /** `port-in-use`: another process holds the port; no other port is tried. */
  reason: "port-in-use" | "listen-failed";
  message: string;
};

export type StartMcpServerResult = ({ ok: true } & RunningMcpServer) | StartMcpServerFailure;

/**
 * Serves the MCP over HTTP on `127.0.0.1`, path `/mcp`. `Host` and `Origin` are checked before the
 * SDK sees a request: only `127.0.0.1:<port>` and `localhost:<port>` as `Host`, and no `Origin`
 * outside `allowedOrigins`, but that of the mount's own page on the mount. Whoever passes them has
 * the full rights of a program of this machine, so a request a proxy forwarded is refused: it comes
 * from elsewhere, whatever its `Host` became.
 */
export async function startMcpServer(
  options: StartMcpServerOptions,
): Promise<StartMcpServerResult> {
  const { services, port = DEFAULT_PORT, allowedOrigins = [], onCall, mount, place } = options;
  const origins: ReadonlySet<string> = new Set(allowedOrigins);
  const mcp = createMcpEndpoint(() =>
    createMcpServer(services, { onCall, ...(place === undefined ? {} : { place }) }),
  );
  let boundPort = port;

  const mounted = (req: IncomingMessage) => mount?.serves(pathOf(req)) === true;
  const opensSocket = (req: IncomingMessage) =>
    mounted(req) && req.headers.upgrade?.toLowerCase() === "websocket";

  // A client may offer another protocol on any request (`h2c`): it is answered as if it did not.
  const http = createServer({ shouldUpgradeCallback: opensSocket }, (req, res) => {
    const refusal = refuse(req, boundPort, origins, mounted(req));
    if (refusal !== undefined) {
      reply(res, refusal.status, refusal.message);
      return;
    }
    // Past `refuse`, an `Origin` is one of `allowedOrigins`: a browser client, which needs CORS,
    // or the mount's own page, which does not.
    const { origin } = req.headers;
    if (origin !== undefined && origins.has(origin) && allowCors(req, res, origin)) return;
    if (mounted(req)) mount?.request(req, res);
    else void mcp.handle(req, res, undefined);
  });
  // No limit to how long a connection stays idle: only the client ends it. Node closes one after 5 s,
  // and a request sent at that moment is lost, which a client does not send again when it is a POST
  // (`fetch` of Bun: ECONNRESET). The clients are programs of this machine, so none is left behind.
  http.keepAliveTimeout = 0;
  if (mount !== undefined) {
    http.on("upgrade", (req, socket, head) => {
      // The client may go away at any moment, and nobody else listens yet.
      socket.on("error", () => socket.destroy());
      const refusal = refuse(req, boundPort, origins, mounted(req));
      if (refusal === undefined && opensSocket(req)) return mount.upgrade(req, socket, head);
      const { status, message } = refusal ?? { status: 400, message: "Not a WebSocket." };
      refuseUpgrade(socket, status, message);
    });
  }

  const listened = await listenLocally(http, port);
  if (!listened.ok) {
    await mcp.close();
    return listened;
  }
  boundPort = listened.port;

  return {
    ok: true,
    url: `http://${LOOPBACK}:${boundPort}${MCP_PATH}`,
    async close() {
      await mcp.close();
      await mount?.close();
      await new Promise<void>((resolve) => {
        http.close(() => resolve());
        http.closeAllConnections();
      });
    },
  };
}

/**
 * What reverse proxies and tunnels add to a request they forward. One that adds none of them and
 * writes `Host` over cannot be told from a program of this machine.
 */
const FORWARDING_HEADERS = [
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
  "cf-connecting-ip",
  "tailscale-user-login",
] as const;

/** Why a request is refused before the SDK sees it, or `undefined` if it may go on. */
function refuse(
  req: IncomingMessage,
  port: number,
  origins: ReadonlySet<string>,
  mounted: boolean,
): { status: number; message: string } | undefined {
  const hostHeader = req.headers.host?.toLowerCase();
  if (hostHeader !== `${LOOPBACK}:${port}` && hostHeader !== `localhost:${port}`) {
    return { status: 403, message: "Forbidden: invalid Host header." };
  }
  if (FORWARDING_HEADERS.some((name) => req.headers[name] !== undefined)) {
    return {
      status: 403,
      message:
        "Forbidden: a proxy forwarded this request, and this server is for programs of its own " +
        "machine. `agentdesign serve --remote` serves others.",
    };
  }
  const origin = req.headers.origin;
  const own = mounted && origin === `http://${hostHeader}`;
  if (origin !== undefined && !own && !origins.has(origin)) {
    return { status: 403, message: "Forbidden: this Origin is not allowed." };
  }
  if (!mounted && pathOf(req) !== MCP_PATH) {
    return { status: 404, message: `Not found: the MCP endpoint is ${MCP_PATH}.` };
  }
  return undefined;
}

// Not `new URL`: it throws on some malformed request targets. Absolute-form targets get a 404.
export const pathOf = (req: IncomingMessage) => (req.url ?? "").split("?", 1)[0] ?? "";

/** Answers a request to open a WebSocket with an error: there is no `ServerResponse` for it. */
export function refuseUpgrade(socket: Duplex, status: number, message: string): void {
  socket.end(
    `HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ""}\r\nConnection: close\r\n` +
      `Content-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message)}\r\n\r\n${message}`,
  );
}

/**
 * Adds the CORS headers that let the browser page at `origin`, already allowed, read the
 * response. Answers a preflight (`OPTIONS`) itself and returns `true`: the request is done.
 */
function allowCors(req: IncomingMessage, res: ServerResponse, origin: string): boolean {
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("vary", "Origin");
  res.setHeader("access-control-expose-headers", "mcp-session-id, mcp-protocol-version");
  if (req.method !== "OPTIONS") return false;
  const requested = req.headers["access-control-request-headers"];
  res.writeHead(204, {
    "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
    ...(requested === undefined ? {} : { "access-control-allow-headers": requested }),
    "access-control-max-age": "600",
  });
  res.end();
  return true;
}

function reply(res: ServerResponse, status: number, message: string): void {
  const body = JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
  res.writeHead(status, { "content-type": "application/json" });
  res.end(body);
}

/** Listens on 127.0.0.1, the only address any server of agentdesign has: what is beyond is a proxy's. */
export function listenLocally(
  http: ReturnType<typeof createServer>,
  port: number,
): Promise<{ ok: true; port: number } | StartMcpServerFailure> {
  return new Promise((resolve) => {
    const onError = (error: NodeJS.ErrnoException) => {
      http.off("listening", onListening);
      resolve(
        error.code === "EADDRINUSE"
          ? {
              ok: false,
              reason: "port-in-use",
              message:
                `Port ${port} on ${LOOPBACK} is already in use, so the MCP server cannot start. ` +
                "Close the program using it, or choose another port and update the agent's MCP URL.",
            }
          : {
              ok: false,
              reason: "listen-failed",
              message: `The MCP server cannot listen on ${LOOPBACK}:${port}: ${error.message}`,
            },
      );
    };
    const onListening = () => {
      http.off("error", onError);
      const address = http.address();
      resolve({ ok: true, port: typeof address === "object" && address ? address.port : port });
    };
    http.once("error", onError);
    http.once("listening", onListening);
    try {
      http.listen({ port, host: LOOPBACK, exclusive: true });
    } catch (error) {
      // An invalid port throws synchronously.
      http.off("error", onError);
      http.off("listening", onListening);
      const message = error instanceof Error ? error.message : String(error);
      resolve({
        ok: false,
        reason: "listen-failed",
        message: `Cannot listen on port ${port}: ${message}`,
      });
    }
  });
}
