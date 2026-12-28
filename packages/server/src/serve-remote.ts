import {
  createMcpEndpoint,
  createMcpServer,
  DEFAULT_PORT,
  imageFailure,
  listenLocally,
  pathOf,
  refuseUpgrade,
  type VerifiedCaller,
} from "@opendesign/mcp";
import {
  type Account,
  HOST_EVENTS_PATH,
  hostActionPath,
  projectPath,
  SESSION_PATH,
  SYNC_PATH,
  SYNC_SOCKET_PATH,
} from "@opendesign/core";
import * as fs from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import {
  type AccessStore,
  authorOf,
  type Identity,
  openAccessStore,
  type Role,
} from "./access-store.ts";
import { errorMessage } from "./atomic-write.ts";
import type { ChromiumRenderer } from "./chromium.ts";
import {
  type Bucket,
  createBucket,
  createSlots,
  REMOTE_LIMITS,
  type RemoteLimits,
  type Slots,
} from "./limits.ts";
import {
  pageHeaders,
  type PageFiles,
  pageSecurityPolicy,
  readPageFiles,
  withSignIn,
} from "./page-files.ts";
import {
  openRemoteProject,
  type RemoteProject,
  type RemoteProjectOptions,
} from "./remote-project.ts";
import type { SocketTenant } from "./sync-http.ts";

export type ServeRemoteOptions = {
  /** Where the access and each project's images and fonts are (`access-store.ts`). It must exist. */
  data: string;
  /**
   * The addresses people and agents reach the server at, `https://design.example.com`: the only
   * `Host` and `Origin` taken. Whatever proxy is in front must leave `Host` as it was asked.
   */
  urls: readonly string[];
  /** `0` lets the system pick a free port. Defaults to the app's, 7431. */
  port?: number;
  /** The page people open, built (`dist/renderer`). None unless given. */
  page?: string;
  /** Tests only. */
  limits?: Partial<RemoteLimits>;
  /** Tests only: what captures, in place of a Chromium for each project. */
  renderer?: ChromiumRenderer;
  /** Tests only. */
  network?: RemoteProjectOptions["network"];
  /** Tests only: when the access ends. */
  clock?: () => number;
  /** Tests only: how often what is open is checked again. */
  checkEveryMs?: number;
};

export type RunningRemoteService = {
  /** Where it listens, on 127.0.0.1: for the proxy in front, no one else. */
  local: string;
  close(): Promise<void>;
};

/** A session of a browser. `__Host-`: over TLS alone, for this very host, and no other sets it. */
const SESSION_COOKIE = "__Host-agentdesign";
/** The longest `POST /auth/session` body: a token, and little else. */
const MAX_SIGN_IN_BYTES = 4096;
/** The longest request to the MCP. */
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
/** How long a body that is sent may stay without a byte, and may take in all. */
const UPLOAD_SILENCE_MS = 15_000;
const UPLOAD_MS = 5 * 60_000;
/** How long the rest of a refused request is waited for. */
const LINGER_MS = 5000;
/** How soon what is open ends after its access did. What is asked or sent meanwhile is refused. */
const CHECK_EVERY_MS = 1000;
/**
 * How long a connection with nothing on it is kept: longer than the proxies in front do (90 s for
 * `tailscaled` and `cloudflared`). The first to close must be the one that asks, or a request may be
 * on its way to a connection that closes, and is lost.
 */
const KEEP_ALIVE_MS = 120_000;
/**
 * How long a read of a page waits for others of the same person to end, past `limits.running`. A page
 * asks for all the images of a design at once, which HTTP/2 does not hold back.
 */
const READ_WAITS_MS = 20_000;

/** The page's address, for the project it is about. */
const PAGE_ROUTE = /^(?:\/|(\/projects\/[0-9a-f]+)\/?)$/;
const ACTIONS = hostActionPath("");
const ROUTE = /^\/projects\/([^/]+)(\/mcp|\/images|\/sync(?:\/.*)?)$/;

/** Who asks, and how it proved it. A cookie is sent by a browser, whatever page asks. */
type Asker = { identity: Identity; by: "token" | "session" };
/** What one agent or person has used of its share (`RemoteLimits`). */
type Share = {
  requests: Bucket;
  downloads: Bucket;
  images: Slots;
  running: number;
  sockets: number;
};
/** One MCP request let in. */
type Call = { project: RemoteProject; projectId: string; asker: Asker; role: Role; share: Share };
/** Something open that ends with its access. */
type Live = { allowed(): boolean; end(): void };

/** Why a request goes no further. */
class Refusal {
  readonly status: number;
  readonly message: string;
  readonly headers: Readonly<Record<string, string>>;
  constructor(status: number, message: string, headers: Record<string, string> = {}) {
    this.status = status;
    this.message = message;
    this.headers = headers;
  }
}

const NOT_SIGNED_IN = () =>
  new Refusal(401, "No valid credential: it is missing, unknown, expired or revoked.", {
    "www-authenticate": "Bearer",
  });
/** The same whether there is such a project or not. */
const NO_PROJECT = () => new Refusal(404, "No such project, or no access to it.");
const tooMany = (waitMs: number, message: string) =>
  new Refusal(429, message, { "retry-after": String(Math.max(1, Math.ceil(waitMs / 1000))) });

/**
 * Serves the projects of a data folder to agents and people beyond this machine, through a proxy that
 * has the TLS. The rules, each asked before the next:
 *
 * 0. The page itself, and its script, style and font, are anyone's: they are the same for all, and say
 *    nothing of what is here.
 * 1. `Host` is one of `urls`, and so is `Origin` when there is one. Nothing a proxy or a client adds
 *    (`X-Forwarded-For`, an address, a name) is read: none gives anything.
 * 2. The credential: an agent's token, or a person's token or session. An agent only reaches the
 *    MCP, and a person all but the MCP.
 * 3. Its share of the server (`RemoteLimits`).
 * 4. The project: what it was given there, asked again at each call, message and answer.
 */
export async function serveRemote(
  options: ServeRemoteOptions,
): Promise<({ ok: true } & RunningRemoteService) | { ok: false; message: string }> {
  const limits: RemoteLimits = { ...REMOTE_LIMITS, ...options.limits };
  const { port = DEFAULT_PORT, checkEveryMs = CHECK_EVERY_MS } = options;
  const hosts = new Map<string, string>();
  const origins = new Set<string>();
  for (const given of options.urls) {
    const url = readPublicUrl(given);
    if (typeof url === "string") return { ok: false, message: url };
    hosts.set(url.host, url.origin);
    origins.add(url.origin);
  }
  if (hosts.size === 0)
    return { ok: false, message: "Give the address it is reached at (`--url`)." };

  let page: PageFiles | null = null;
  if (options.page !== undefined) {
    const read = await readPageFiles(options.page);
    if (!read.ok) return read;
    page = withSignIn(read.files);
  }

  let data: string;
  let store: AccessStore;
  try {
    data = await fs.realpath(options.data);
    store = openAccessStore(data, options.clock === undefined ? {} : { clock: options.clock });
  } catch (error) {
    return { ok: false, message: `Cannot open ${options.data}: ${errorMessage(error)}` };
  }

  const shares = new Map<string, Share>();
  function shareOf({ principal }: Identity): Share {
    const known = shares.get(principal.id);
    if (known !== undefined) return known;
    const share: Share = {
      requests: createBucket(limits.requests),
      downloads: createBucket(limits.downloads),
      images: createSlots(limits.images),
      running: 0,
      sockets: 0,
    };
    shares.set(principal.id, share);
    return share;
  }
  const allImages = createSlots(limits.imagesInAll);
  let runningInAll = 0;
  /** What waits for a request to end. */
  const waiting = new Set<() => void>();
  /** Whether `share` may run one more: it then does, until `leaveRoom`. */
  function takeRoom(share: Share): boolean {
    if (share.running >= limits.running || runningInAll >= limits.runningInAll) return false;
    share.running++;
    runningInAll++;
    return true;
  }
  function leaveRoom(share: Share): void {
    share.running--;
    runningInAll--;
    for (const look of waiting) look();
  }
  /** `takeRoom`, waiting for it at most `READ_WAITS_MS`, or until `res` is gone. */
  function waitForRoom(share: Share, res: ServerResponse): Promise<boolean> {
    if (takeRoom(share)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const end = (taken: boolean) => {
        clearTimeout(late);
        waiting.delete(look);
        res.off("close", gone);
        resolve(taken);
      };
      // The room is taken as it is seen: another that waits looks right after.
      const look = () => {
        if (takeRoom(share)) end(true);
      };
      const gone = () => end(false);
      const late = setTimeout(gone, READ_WAITS_MS);
      waiting.add(look);
      res.once("close", gone);
    });
  }

  const live = new Set<Live>();
  const projects = new Map<string, Promise<RemoteProject | null>>();
  /** Those whose project is gone, on their way out. */
  const leaving = new Set<Promise<unknown>>();
  let stopping = false;

  /** The project of that ID, which the store has, opened at its first call. */
  async function projectOf(id: string): Promise<RemoteProject> {
    const known = projects.get(id);
    const opening =
      known ??
      open(id).catch((error: unknown) => {
        console.error(`Project ${id} did not open:`, error);
        return null;
      });
    if (known === undefined) projects.set(id, opening);
    const project = await opening;
    if (project !== null) return project;
    // Asked again, it may open: its folder is back.
    if (projects.get(id) === opening) projects.delete(id);
    throw new Refusal(
      503,
      "The project cannot be opened: the server's owner finds why in its log.",
    );
  }

  async function open(id: string): Promise<RemoteProject | null> {
    const project = store.project(id);
    if (project === undefined) return null;
    const { renderer, network } = options;
    const opened = await openRemoteProject({
      project,
      store,
      data,
      imageBytes: limits.imageBytes,
      ...(renderer === undefined ? {} : { renderer }),
      ...(network === undefined ? {} : { network }),
    });
    if (opened.ok) return opened.project;
    console.error(`Project ${project.name} (${id}) did not open: ${opened.message}`);
    return null;
  }

  /** Ends what is open and no longer allowed, and closes the projects that are gone. */
  function check(): void {
    for (const each of live) if (!each.allowed()) each.end();
    for (const [id, opening] of projects) {
      if (store.project(id) !== undefined) continue;
      projects.delete(id);
      const left = opening
        .then((project) => project?.close())
        .catch((error: unknown) => console.error(`Project ${id} did not close:`, error))
        .finally(() => leaving.delete(left));
      leaving.add(left);
    }
  }
  const checking = setInterval(() => {
    try {
      check();
    } catch (error) {
      console.error("The projects could not be checked:", error);
    }
  }, checkEveryMs);
  checking.unref();

  /** `null`: nothing was given. */
  function askerOf(req: IncomingMessage): Asker | null {
    const { authorization } = req.headers;
    if (authorization !== undefined) {
      // One that is wrong is not made up for by a cookie.
      const token = /^Bearer +([\w-]+) *$/i.exec(authorization)?.[1];
      const identity = token === undefined ? null : store.authenticate(token);
      return identity === null ? null : { identity, by: "token" };
    }
    const secret = cookieOf(req, SESSION_COOKIE);
    const identity = secret === undefined ? null : store.resumeSession(secret);
    return identity === null ? null : { identity, by: "session" };
  }

  /** Rule 1. */
  function checkHost(req: IncomingMessage): string {
    const { host, origin } = req.headers;
    // A proxy may write out the port that `https` has anyway.
    const asked = host?.toLowerCase().replace(/:443$/, "") ?? "";
    const address = hosts.get(asked);
    if (address === undefined) throw new Refusal(403, "Forbidden: invalid Host header.");
    if (origin !== undefined && !origins.has(origin)) {
      throw new Refusal(403, "Forbidden: this Origin is not allowed.");
    }
    return address;
  }

  /** Rules 2 to 4, for a request to `/projects/<id>…`. */
  async function admit(req: IncomingMessage) {
    const [, projectId = "", rest = ""] = ROUTE.exec(pathOf(req)) ?? [];
    if (rest === "") throw new Refusal(404, "Nothing is here.");
    const asker = askerOf(req);
    if (asker === null) throw NOT_SIGNED_IN();
    const share = shareOf(asker.identity);
    const wait = share.requests.take();
    if (wait > 0) throw tooMany(wait, "Too many requests: wait before the next one.");
    const role = store.roleOf(asker.identity, projectId);
    if (role === null) throw NO_PROJECT();
    const { kind } = asker.identity.principal;
    if (rest === "/mcp" && kind !== "agent") {
      throw new Refusal(403, "The MCP is for agents: this credential is a person's.");
    }
    if (rest.startsWith(SYNC_PATH) && kind !== "person") {
      throw new Refusal(403, "Views are for people: this credential is an agent's. Use the MCP.");
    }
    if (stopping) throw new Refusal(503, "The server is stopping.");
    return { projectId, rest, asker, share, role };
  }

  /** What the asker may do now. Not known to be allowed is not allowed. */
  function roleNow({ identity }: Asker, projectId: string): Role | null {
    try {
      return store.roleOf(identity, projectId);
    } catch (error) {
      console.error("The access could not be checked:", error);
      return null;
    }
  }

  const mcp = createMcpEndpoint<Call & { address: string }>((call) => {
    const { project, projectId, asker, role, share, address } = call;
    const { principal } = asker.identity;
    const caller: VerifiedCaller = {
      id: authorOf(principal),
      writes: role === "write",
      allowed() {
        const now = roleNow(asker, projectId);
        return role === "write" ? now === "write" : now !== null;
      },
    };
    const services = project.services(async (download) => {
      const wait = share.downloads.take();
      if (wait > 0) {
        return imageFailure(
          "too-many-requests",
          `Too many images were downloaded: the next one can be in ${Math.ceil(wait / 1000)} s.`,
        );
      }
      return share.images.run(() => allImages.run(download));
    }, caller.allowed);
    return createMcpServer(services, {
      caller,
      onCall: project.onCall,
      notes: notesFor(caller, `${address}${projectPath(projectId)}/images`),
    });
  });

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const address = checkHost(req);
    if (pathOf(req) === SESSION_PATH) return answerSession(req, res);
    if (givePage(req, res, address)) return;
    const { projectId, rest, asker, share, role } = await admit(req);
    // `open` reads a design into memory, as a view of it does.
    const reads = req.method === "GET" || req.method === "HEAD" || rest === hostActionPath("open");
    checkPage(req, asker, !reads);
    if (!reads && role !== "write" && rest.startsWith(ACTIONS)) {
      throw new Refusal(403, "Your access to this project is to read it.");
    }
    const waits = reads && rest.startsWith(SYNC_PATH) && rest !== HOST_EVENTS_PATH;
    if (!(waits ? await waitForRoom(share, res) : takeRoom(share))) {
      throw tooMany(1000, "Too many requests are running: wait for one to end.");
    }
    if (res.destroyed) return leaveRoom(share);
    const answering: Live = {
      // One let in to write ends when it may only read: the next one is told so.
      allowed: () => {
        const now = roleNow(asker, projectId);
        return reads || role === "read" ? now !== null : now === "write";
      },
      end: () => res.destroy(),
    };
    live.add(answering);
    res.once("close", () => {
      live.delete(answering);
      leaveRoom(share);
    });
    const project = await projectOf(projectId);
    if (res.destroyed) return;
    if (rest === "/mcp") {
      const body = req.method === "POST" ? await readMessage(req) : undefined;
      return mcp.handle(req, res, { project, projectId, asker, role, share, address }, body);
    }
    if (rest === "/images")
      return receiveImage(req, res, { project, projectId, asker, role, share });
    if (!rest.startsWith(`${SYNC_PATH}/`)) throw new Refusal(404, "Nothing is here.");
    // The mount knows no project: its paths start at its own.
    req.url = (req.url ?? "").slice(projectPath(projectId).length);
    project.sync.request(req, res, callerOf(asker, projectId));
  }

  /** A view's caller: its access is asked again before each message, each way. */
  const callerOf = (asker: Asker, projectId: string) => ({
    // Of the person, not of the session: a browser that signs in again finds its view.
    id: asker.identity.principal.id,
    may(feature?: string) {
      const now = roleNow(asker, projectId);
      return feature === "write" ? now === "write" : now !== null;
    },
  });

  /**
   * The page, or one of its files: the same for everyone, so it tells nothing, not even whether
   * there is such a project. What it then asks for is checked as any other request.
   */
  function givePage(req: IncomingMessage, res: ServerResponse, address: string): boolean {
    if (page === null || (req.method !== "GET" && req.method !== "HEAD")) return false;
    const path = pathOf(req);
    const about = PAGE_ROUTE.exec(path);
    const file = page.get(about === null ? path : "/");
    if (file === undefined) return false;
    res.writeHead(200, {
      ...pageHeaders(pageSecurityPolicy(address, { project: about?.[1] ?? null })),
      "content-type": file.type,
      "content-length": file.bytes.byteLength,
      // Another version of the server gives another page. No proxy may change it.
      "cache-control": "no-store, no-transform",
    });
    res.end(req.method === "HEAD" ? undefined : file.bytes);
    return true;
  }

  /** Who `identity` is, and what they may open, as the page shows it. */
  function accountOf({ principal }: Identity, expiresAt: number): Account {
    const grants = store.grants().filter(({ principalId }) => principalId === principal.id);
    return {
      id: principal.id,
      name: principal.name,
      expiresAt: new Date(expiresAt).toISOString(),
      projects: store.projects().flatMap(({ id, name }) => {
        const grant = grants.find(({ projectId }) => projectId === id);
        return grant === undefined ? [] : [{ id, name, writes: grant.role === "write" }];
      }),
    };
  }

  /** `POST`: a person's token for a session. `GET`: whose it is. `DELETE`: ends it. */
  async function answerSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET") {
      const asker = askerOf(req);
      if (asker === null) throw NOT_SIGNED_IN();
      checkPage(req, asker, false);
      const wait = shareOf(asker.identity).requests.take();
      if (wait > 0) throw tooMany(wait, "Too many requests: wait before the next one.");
      if (asker.identity.principal.kind !== "person") {
        throw new Refusal(403, "This credential is an agent's: it calls the MCP.");
      }
      return give(res, 200, accountOf(asker.identity, asker.identity.expiresAt));
    }
    if (req.method !== "POST" && req.method !== "DELETE") {
      throw new Refusal(405, "Only GET, POST and DELETE.", { allow: "GET, POST, DELETE" });
    }
    checkPage(req, { by: "session" }, true);
    if (req.method === "DELETE") {
      const asker = askerOf(req);
      if (asker !== null) store.endSession(asker.identity);
      res.writeHead(204, { "set-cookie": sessionCookie("", 0) });
      res.end();
      return;
    }
    const body = await readBody(req, MAX_SIGN_IN_BYTES, UPLOAD_SILENCE_MS);
    const identity = store.authenticate(tokenIn(body) ?? "");
    if (identity === null) throw NOT_SIGNED_IN();
    if (identity.principal.kind !== "person") {
      throw new Refusal(
        403,
        "This credential is an agent's: it calls the MCP, and opens no session.",
      );
    }
    const wait = shareOf(identity).requests.take();
    if (wait > 0) throw tooMany(wait, "Too many requests: wait before the next one.");
    const { secret, expiresAt } = store.openSession(identity);
    const seconds = Math.floor((expiresAt - (options.clock ?? Date.now)()) / 1000);
    res.setHeader("set-cookie", sessionCookie(secret, seconds));
    give(res, 200, accountOf(identity, expiresAt));
  }

  /** `POST /projects/<id>/images`: the bytes of an image, for one that is on the client's machine. */
  async function receiveImage(req: IncomingMessage, res: ServerResponse, call: Call) {
    const { project, projectId, asker, role, share } = call;
    if (req.method !== "POST") throw new Refusal(405, "Only POST.", { allow: "POST" });
    if (role !== "write") throw new Refusal(403, "Your access to this project is to read it.");
    const mine = share.images.take();
    const ours = mine === null ? null : allImages.take();
    try {
      if (ours === null) throw tooMany(1000, "Other images are on their way: send this one after.");
      const bytes = await readBody(req, limits.imageBytes, UPLOAD_SILENCE_MS);
      if (roleNow(asker, projectId) !== "write") throw NO_PROJECT();
      const added = await project.addImage(bytes);
      if (added.ok) {
        const { src, type, width, height } = added;
        return give(res, 201, { src, type, width, height });
      }
      const status =
        added.reason === "storage-failed" ? 500 : added.reason === "too-large" ? 413 : 415;
      give(res, status, { error: { reason: added.reason, message: added.message } });
    } finally {
      ours?.();
      mine?.();
    }
  }

  async function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
    checkHost(req);
    const { projectId, asker, share, role } = await admit(req);
    checkPage(req, asker, true);
    const project = await projectOf(projectId);
    if (socket.destroyed) return;
    if (share.sockets >= limits.sockets) throw tooMany(1000, "Too many views are open: close one.");
    const messages = createBucket(limits.messages);
    let opened: Live | null = null;
    const caller = callerOf(asker, projectId);
    const tenant: SocketTenant = {
      ...caller,
      received: () => messages.owe(),
      opened(end, reconnect) {
        share.sockets++;
        // Renegotiate features on a changed grant. Only revoked access ends the view.
        opened = {
          allowed: () => roleNow(asker, projectId) === role,
          end: () => (caller.may() ? reconnect() : end()),
        };
        live.add(opened);
      },
      closed() {
        share.sockets--;
        if (opened !== null) live.delete(opened);
      },
    };
    req.url = SYNC_SOCKET_PATH;
    project.sync.upgrade(req, socket, head, tenant);
  }

  const http = createServer({ shouldUpgradeCallback: opensSocket }, (req, res) => {
    for (const [name, value] of Object.entries(SAFE_HEADERS)) res.setHeader(name, value);
    answer(req, res).catch((error: unknown) => {
      const { status, message, headers } = refusalOf(error);
      if (res.headersSent || res.destroyed) return void res.destroy();
      // As an MCP client reads it.
      const body = JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
      res.writeHead(status, {
        ...headers,
        connection: "close",
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      });
      res.write(body);
      closeAfterBody(req, res);
    });
  });
  http.maxConnections = limits.connections;
  http.keepAliveTimeout = KEEP_ALIVE_MS;
  http.on("upgrade", (req, socket, head) => {
    // The client may go away at any moment, and nobody else listens yet.
    socket.on("error", () => socket.destroy());
    upgrade(req, socket, head).catch((error: unknown) => {
      const { status, message } = refusalOf(error);
      refuseUpgrade(socket, status, message);
    });
  });

  const listened = await listenLocally(http, port);
  if (!listened.ok) {
    clearInterval(checking);
    await mcp.close();
    store.close();
    return { ok: false, message: listened.message };
  }

  async function stop(): Promise<void> {
    stopping = true;
    clearInterval(checking);
    // The writes running first: none is cut short.
    const opened = await Promise.all(projects.values());
    await Promise.all([...opened.map((project) => project?.close()), ...leaving]);
    await mcp.close();
    await new Promise<void>((resolve) => {
      http.close(() => resolve());
      http.closeAllConnections();
    });
    store.close();
  }
  let stopped: Promise<void> | null = null;
  return {
    ok: true,
    local: `http://127.0.0.1:${listened.port}`,
    close: () => (stopped ??= stop()),
  };
}

const SAFE_HEADERS: Readonly<Record<string, string>> = {
  "cache-control": "no-store",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function refusalOf(error: unknown): Refusal {
  if (error instanceof Refusal) return error;
  console.error("A request failed:", error);
  return new Refusal(500, "The server failed to answer.");
}

/** Whether it asks to open the socket of a project. */
const opensSocket = (req: IncomingMessage) =>
  req.headers.upgrade?.toLowerCase() === "websocket" &&
  ROUTE.exec(pathOf(req))?.[2] === SYNC_SOCKET_PATH;

/**
 * What a browser sends with its session, another site may have made it send: what changes
 * something, or opens a socket, says it comes from a page of here.
 */
function checkPage(req: IncomingMessage, { by }: Pick<Asker, "by">, changes: boolean): void {
  if (by !== "session") return;
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") {
    throw new Refusal(403, "Forbidden: another site asked for this.");
  }
  if (changes && req.headers.origin === undefined) {
    throw new Refusal(403, "Forbidden: the request does not say its Origin.");
  }
}

/** The URL people reach the server at, or why it cannot be one. */
export function readPublicUrl(given: string): URL | string {
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    return `\`${given}\` is not a URL: give one as \`https://design.example.com\`.`;
  }
  // The tokens and the cookies go in clear without TLS: only to this machine, to try it.
  const here = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && here)) {
    return `\`${given}\` must be an \`https:\` URL: the credentials would be sent in clear.`;
  }
  if (`${url.origin}/` !== url.href) {
    return `\`${given}\` must be the address alone, with no path: \`${url.origin}\`.`;
  }
  return url;
}

function cookieOf(req: IncomingMessage, name: string): string | undefined {
  const values = (req.headers.cookie ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair.startsWith(`${name}=`));
  // Two of the same name: one was put there by someone else.
  return values.length === 1 ? values[0]?.slice(name.length + 1) : undefined;
}

const sessionCookie = (secret: string, seconds: number) =>
  `${SESSION_COOKIE}=${secret}; Path=/; Max-Age=${seconds}; Secure; HttpOnly; SameSite=Strict`;

function tokenIn(body: Uint8Array): string | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body).toString("utf8"));
    const token = (parsed as { token?: unknown } | null)?.token;
    return typeof token === "string" ? token : undefined;
  } catch {
    return undefined;
  }
}

/** The whole body, unless it is over `most` bytes, stops for `silenceMs` or takes `UPLOAD_MS`. */
function readBody(req: IncomingMessage, most: number, silenceMs: number): Promise<Uint8Array> {
  const tooLarge = new Refusal(413, `At most ${most} bytes.`);
  if (Number(req.headers["content-length"] ?? 0) > most) return Promise.reject(tooLarge);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const slow = () => fail(new Refusal(408, "The body took too long to come."));
    let silence = setTimeout(slow, silenceMs);
    const whole = setTimeout(slow, UPLOAD_MS);
    const settle = () => {
      clearTimeout(silence);
      clearTimeout(whole);
      req.off("data", read);
    };
    const fail = (why: Refusal) => {
      settle();
      req.pause();
      reject(why);
    };
    const read = (chunk: Buffer) => {
      size += chunk.length;
      if (size > most) return fail(tooLarge);
      chunks.push(chunk);
      clearTimeout(silence);
      silence = setTimeout(slow, silenceMs);
    };
    req.on("data", read);
    req.once("end", () => {
      settle();
      resolve(new Uint8Array(Buffer.concat(chunks)));
    });
    // Gone before the end: nobody reads the answer.
    req.once("close", () => fail(new Refusal(400, "The body was cut.")));
    req.once("error", () => fail(new Refusal(400, "The body was cut.")));
  });
}

/**
 * Ends a refusal, all of it written, once what is left of the request came, thrown away, or
 * `LINGER_MS` passed. Closed with bytes still on their way, the connection would be reset, and
 * whoever still sends could lose the answer.
 */
function closeAfterBody(req: IncomingMessage, res: ServerResponse): void {
  if (req.complete || req.destroyed) return void res.end();
  const late = setTimeout(() => res.end(), LINGER_MS);
  const close = () => {
    clearTimeout(late);
    res.end();
  };
  req.once("end", close);
  req.once("close", close);
  req.resume();
}

/**
 * The JSON of a request to the MCP. A list of messages, which old versions of the protocol allow, is
 * refused: each call counts, and is to be asked alone.
 */
async function readMessage(req: IncomingMessage): Promise<unknown> {
  const bytes = await readBody(req, MAX_MESSAGE_BYTES, UPLOAD_SILENCE_MS);
  let message: unknown;
  try {
    message = JSON.parse(Buffer.from(bytes).toString("utf8"));
  } catch {
    throw new Refusal(400, "The body is not JSON.");
  }
  if (Array.isArray(message)) throw new Refusal(400, "One message in each request: send no batch.");
  return message;
}

function give(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

/** What an agent of elsewhere is told at the connection. */
function notesFor({ id, writes }: VerifiedCaller, images: string): string {
  return [
    `This server is not on your machine. You are \`${id}\` here, whatever your client calls itself: your changes, claims and checkpoints are under that name.${writes ? "" : " You may read this project, not change it."}`,
    "Its designs are named `opendesign://…`: the `path` list_files gives, for `path` and `file` in every call. It takes no path, and reads no file.",
    ...(writes
      ? [
          `To use an image of your machine, send its bytes, then use the \`src\` answered: \`curl --data-binary @image.png -H "Content-Type: application/octet-stream" -H "Authorization: Bearer <the token of this connection>" ${images}\`.`,
        ]
      : []),
  ].join("\n");
}
