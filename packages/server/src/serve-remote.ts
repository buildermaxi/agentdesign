import {
  createMcpEndpoint,
  createProjectsServer,
  DEFAULT_PORT,
  imageFailure,
  type ListedDesign,
  listenLocally,
  MCP_PATH,
  NOT_RUN,
  pathOf,
  type Projects,
  refuseUpgrade,
  remoteNotes,
  type VerifiedCaller,
} from "@opendesign/mcp";
import {
  type Account,
  DEVICE_PATH,
  HOST_EVENTS_PATH,
  hostActionPath,
  INVITATION_PATH,
  type InvitationRefusal,
  type InvitationView,
  projectPath,
  readCode,
  IMAGES_PATH,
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
  type Device,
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
  encodingFor,
  type PageFiles,
  pageSecurityPolicy,
  readPageFiles,
  withBrotli,
  withSignIn,
} from "./page-files.ts";
import { readPublicUrl } from "./public-url.ts";
import {
  designsOfClosed,
  type PageCounts,
  openRemoteProject,
  projectOfReference,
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
  /** Tests only: how the designs of a project that is not open are listed, and how long is waited for. */
  listing?: { designsOf?: typeof designsOfClosed; waitMs?: number };
};

export type RunningRemoteService = {
  /** Where it listens, on 127.0.0.1: for the proxy in front, no one else. */
  local: string;
  close(): Promise<void>;
};

/** A session of a browser. `__Host-`: over TLS alone, for this very host, and no other sets it. */
const SESSION_COOKIE = "__Host-agentdesign";
/** The longest body of a request to sign in: a token or a code, and little else. */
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

/** How long the designs of one project are waited for: past it, it is listed without them. */
const LISTING_MS = 5000;

/** The page's address, for the project it is about. */
const PAGE_ROUTE = /^(?:\/|(\/projects\/[0-9a-f]+)\/?)$/;
const ACTIONS = hostActionPath("");
const ROUTE = /^\/projects\/([^/]+)(\/images|\/sync(?:\/.*)?)$/;
/** Where the MCP of one project was (#123): only said to be elsewhere, whatever its ID and whoever asks. */
const FORMER_MCP = /^\/projects\/[^/]*\/mcp\/?$/;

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
/** One request for a project let in. */
type Call = { project: RemoteProject; projectId: string; asker: Asker; role: Role; share: Share };
/** One request to the MCP let in. `reached`: the access to the project it is for, once that is known. */
type McpCall = { asker: Asker; share: Share; address: string; reached: VerifiedCaller | null };
/** Something open that ends with its access. */
type Live = { allowed(): boolean; end(): void };

/** What an agent reaches each project with (`RemoteProject.services`). */
const PROJECT_SERVICES: Projects["serves"] = new Set([
  "document",
  "assets",
  "images",
  "renderer",
  "app",
  "transactions",
]);

/** Why a request goes no further. */
class Refusal {
  readonly status: number;
  readonly message: string;
  readonly headers: Readonly<Record<string, string>>;
  /** Why a code gave nothing, or that nothing of a call was done, for a client to tell. */
  readonly reason: InvitationRefusal | typeof NOT_RUN | undefined;
  constructor(
    status: number,
    message: string,
    headers: Record<string, string> = {},
    reason?: InvitationRefusal | typeof NOT_RUN,
  ) {
    this.status = status;
    this.message = message;
    this.headers = headers;
    this.reason = reason;
  }
}

const NOT_SIGNED_IN = () =>
  new Refusal(401, "No valid credential: it is missing, unknown, expired or revoked.", {
    "www-authenticate": "Bearer",
  });
/**
 * Said as it is, unlike a token that is refused: whoever has all of a code was given it, and has to
 * know whether to ask for another, or that someone else used it.
 */
const NOT_INVITED = (reason: InvitationRefusal) =>
  new Refusal(401, WHY_NOT_INVITED[reason], {}, reason);
const WHY_NOT_INVITED: Readonly<Record<InvitationRefusal, string>> = {
  unknown: "This code is not valid: look at it again, or ask the server's owner for another.",
  used:
    "This code was used already: each is for one device. Ask the server's owner for another, and " +
    "tell them if it was not you.",
  expired: "This code expired: ask the server's owner for another.",
  revoked: "This invitation was taken back by the server's owner.",
  "no-access": "The project of this invitation is gone, or you no longer have access to it.",
};
/** The same whether there is such a project or not. */
const NO_PROJECT = () => new Refusal(404, "No such project, or no access to it.");
/** Before anything of the request ran, never after: a bridge tells its agent that nothing was done. */
const notRun = (message: string) => new Refusal(503, message, {}, NOT_RUN);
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
 *    MCP, and a person all but the MCP. A code gives one, once, to who sends it on purpose
 *    (`answerInvitation`): it is no credential itself.
 * 3. Its share of the server (`RemoteLimits`).
 * 4. The project: what it was given there, asked again at each call, message and answer. It is the one of
 *    the address, but for the MCP, which has one address: there it is the one each call names (`Projects`).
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
    page = await withBrotli(withSignIn(read.files));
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
  function shareOf({ principal }: Pick<Identity, "principal">): Share {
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
  /** Those of them that are open. */
  const loaded = new Map<string, RemoteProject>();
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
    throw notRun("The project cannot be opened: the server's owner finds why in its log.");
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
    if (opened.ok) {
      loaded.set(id, opened.project);
      return opened.project;
    }
    console.error(`Project ${project.name} (${id}) did not open: ${opened.message}`);
    return null;
  }

  /** Ends what is open and no longer allowed, and closes the projects that are gone. */
  function check(): void {
    for (const each of live) if (!each.allowed()) each.end();
    for (const [id, opening] of projects) {
      if (store.project(id) !== undefined) continue;
      projects.delete(id);
      loaded.delete(id);
      const left = opening
        .then((project) => {
          // One that was still opening.
          loaded.delete(id);
          return project?.close();
        })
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

  /** Rules 2 and 3. */
  function identify(req: IncomingMessage): { asker: Asker; share: Share } {
    const asker = askerOf(req);
    if (asker === null) throw NOT_SIGNED_IN();
    const share = shareOf(asker.identity);
    const wait = share.requests.take();
    if (wait > 0) throw tooMany(wait, "Too many requests: wait before the next one.");
    return { asker, share };
  }

  /** Rules 2 to 4, for a request to `/projects/<id>…`. */
  async function admit(req: IncomingMessage) {
    const [, projectId = "", rest = ""] = ROUTE.exec(pathOf(req)) ?? [];
    if (rest === "") throw new Refusal(404, "Nothing is here.");
    const { asker, share } = identify(req);
    const role = store.roleOf(asker.identity, projectId);
    if (role === null) throw NO_PROJECT();
    const { kind } = asker.identity.principal;
    if (rest.startsWith(SYNC_PATH) && kind !== "person") {
      throw new Refusal(403, "Views are for people: this credential is an agent's. Use the MCP.");
    }
    if (stopping) throw notRun("The server is stopping.");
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

  /** What `identity` may reach now. Not known is nothing. */
  function reachNow({ identity }: Asker): ReturnType<AccessStore["reachOf"]> {
    try {
      return store.reachOf(identity);
    } catch (error) {
      console.error("The access could not be checked:", error);
      return null;
    }
  }

  /** The projects whose designs did not come in time, until they do: they are not listed again meanwhile. */
  const slow = new Set<string>();
  /** And those a design of which could not be read in time: none is read again meanwhile. */
  const unread = new Set<string>();
  const counts: PageCounts = new Map();
  const { designsOf = designsOfClosed, waitMs = LISTING_MS } = options.listing ?? {};
  /** What `work` on project `id` gives in `ms`, else `null`: it is then in `late` until it ends. */
  async function inTime<T>(
    id: string,
    work: Promise<T>,
    late: Set<string>,
    ms = waitMs,
  ): Promise<T | null> {
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        console.error(`Project ${id} was not listed in ${waitMs} ms.`);
        late.add(id);
        void work.catch(() => null).finally(() => late.delete(id));
        resolve(null);
      }, ms);
    });
    try {
      return await Promise.race([work, waited]);
    } catch (error) {
      console.error(`Project ${id} could not be listed: ${errorMessage(error)}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  /** The designs of a project, `null` when they cannot be told now. It is not opened for them. */
  async function listedOf(id: string): Promise<ListedDesign[] | null> {
    const project = store.project(id);
    if (project === undefined || slow.has(id)) return null;
    const listing = loaded.get(id)?.designs() ?? designsOf(project, store, counts);
    const designs = await inTime(id, listing, slow);
    // All its designs are read in one such time, from the first on: the next list goes on from there.
    let end: number | undefined;
    const inOneTime = async (pages: ListedDesign["pages"]) => {
      end ??= performance.now() + waitMs;
      const left = end - performance.now();
      return unread.has(id) || left <= 0 ? null : inTime(id, pages(), unread, left);
    };
    for (const design of designs ?? []) {
      const { pages } = design;
      design.pages = () => inOneTime(pages);
    }
    return designs;
  }

  /** The projects as `call` reaches them: the access to one is asked before it is looked at. */
  function projectsFor(call: McpCall): Projects {
    const { asker, share } = call;
    const list = () =>
      (reachNow(asker) ?? []).map(({ id, name, role }) => ({ id, name, writes: role === "write" }));
    return {
      serves: PROJECT_SERVICES,
      list,
      idOf: projectOfReference,
      async reach(id) {
        const role = roleNow(asker, id);
        if (role === null) return "no-access";
        const caller: VerifiedCaller = {
          id: authorOf(asker.identity.principal),
          writes: role === "write",
          // One let in to write ends when it may only read: the next one is told so.
          allowed() {
            const now = roleNow(asker, id);
            return role === "write" ? now === "write" : now !== null;
          },
        };
        call.reached = caller;
        let project: RemoteProject;
        try {
          project = await projectOf(id);
        } catch (error) {
          if (error instanceof Refusal) return "unavailable";
          throw error;
        }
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
        return { services, caller, onCall: project.onCall };
      },
      designs: listedOf,
      heard: (only) => (told) => {
        const watchers = list()
          .filter(({ id }) => only === undefined || id === only)
          .flatMap(({ id }) => loaded.get(id)?.onCall(told) ?? []);
        return {
          reached() {},
          ended(outcome, about) {
            // Each is read by the people of its own project: nothing of another is said there.
            const said = outcome.ok ? outcome : { ...outcome, message: "The call failed." };
            for (const watcher of watchers) watcher.ended(said, about);
          },
        };
      },
    };
  }

  const mcp = createMcpEndpoint<McpCall>((call) => {
    const { asker, address } = call;
    const id = authorOf(asker.identity.principal);
    return createProjectsServer(projectsFor(call), {
      id,
      allowed: () => reachNow(asker) !== null,
      notes: (writes) => remoteNotes({ id, writes }, address),
    });
  });

  /** One message of an agent: it ends with its credential, and with its access to the project it reached. */
  async function answerMcp(
    req: IncomingMessage,
    res: ServerResponse,
    address: string,
  ): Promise<void> {
    const { asker, share } = identify(req);
    if (asker.identity.principal.kind !== "agent") {
      throw new Refusal(403, "The MCP is for agents: this credential is a person's.");
    }
    if (stopping) throw notRun("The server is stopping.");
    if (!takeRoom(share)) {
      throw tooMany(1000, "Too many requests are running: wait for one to end.");
    }
    const call: McpCall = { asker, share, address, reached: null };
    const answering: Live = {
      allowed: () => reachNow(asker) !== null && call.reached?.allowed() !== false,
      end: () => res.destroy(),
    };
    live.add(answering);
    res.once("close", () => {
      live.delete(answering);
      leaveRoom(share);
    });
    const body = req.method === "POST" ? await readMessage(req) : undefined;
    return mcp.handle(req, res, call, body);
  }

  async function answer(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const address = checkHost(req);
    const path = pathOf(req);
    if (FORMER_MCP.test(path)) {
      throw new Refusal(
        404,
        `The MCP is at ${address}${MCP_PATH} now, for every project: set that URL in your client. ` +
          "The token stays the same.",
      );
    }
    if (path === MCP_PATH) return answerMcp(req, res, address);
    if (path === SESSION_PATH) return answerSession(req, res);
    if (path === INVITATION_PATH || path === DEVICE_PATH) return answerInvitation(req, res, path);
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
    if (rest === IMAGES_PATH)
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
    const vary: Record<string, string> =
      file.brotli === undefined ? {} : { vary: "Accept-Encoding" };
    const encoding =
      file.brotli === undefined ? "identity" : encodingFor(req.headers["accept-encoding"]);
    if (encoding === null) {
      throw new Refusal(406, "The page is given in Brotli, or as it is: accept one of them.", vary);
    }
    const brotli = encoding === "br" ? file.brotli : undefined;
    const bytes = brotli ?? file.bytes;
    res.writeHead(200, {
      ...pageHeaders(pageSecurityPolicy(address, { project: about?.[1] ?? null })),
      "content-type": file.type,
      "content-length": bytes.byteLength,
      ...vary,
      ...(brotli === undefined ? {} : { "content-encoding": "br" }),
      // Another version of the server gives another page. No proxy may change it.
      "cache-control": "no-store, no-transform",
    });
    res.end(req.method === "HEAD" ? undefined : bytes);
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

  /** Counts one request to sign in in the share of who it is for. */
  function spend(who: Pick<Identity, "principal">): void {
    const wait = shareOf(who).requests.take();
    if (wait > 0) throw tooMany(wait, "Too many requests: wait before the next one.");
  }

  /** Uses a code, once the whole request is here, unless whoever sent it is gone. */
  function acceptCode({ code, attempt }: SignIn, device: Device, res: ServerResponse) {
    if (stopping) throw new Refusal(503, "The server is stopping.");
    if (attempt !== undefined && !ATTEMPT.test(attempt)) {
      throw new Refusal(400, "`attempt` is 32 to 128 letters, digits, `-` and `_`.");
    }
    if (res.destroyed) throw new Refusal(400, "The request was cut.");
    const found = store.invitation(code ?? "");
    // Before the code is used: one told to wait still has it.
    if (found.ok) spend(found.invited);
    const accepted = store.accept(code ?? "", attempt ?? null, device);
    if (!accepted.ok) throw NOT_INVITED(accepted.reason);
    if (!found.ok) spend(accepted.identity);
    return accepted;
  }

  /** `POST` alone, the code in the body: no address, no log and no page that opens has it. */
  async function answerInvitation(
    req: IncomingMessage,
    res: ServerResponse,
    path: typeof INVITATION_PATH | typeof DEVICE_PATH,
  ): Promise<void> {
    if (req.method !== "POST") throw new Refusal(405, "Only POST.", { allow: "POST" });
    if (path === INVITATION_PATH) {
      checkPage(req, { by: "session" }, false);
      const { code } = signInOf(await readBody(req, MAX_SIGN_IN_BYTES, UPLOAD_SILENCE_MS));
      const found = store.invitation(code ?? "");
      if (!found.ok) throw NOT_INVITED(found.reason);
      spend(found.invited);
      const { principal, project, role, expiresAt } = found.invited;
      const { id, name } = project;
      const view: InvitationView = {
        name: principal.name,
        project: { id, name, writes: role === "write" },
        expiresAt: new Date(expiresAt).toISOString(),
      };
      return give(res, 200, view);
    }
    // A page would have a token its scripts can read: it gets a session.
    if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
      throw new Refusal(403, `This is for a program: a page signs in at ${SESSION_PATH}.`);
    }
    const asked = signInOf(await readBody(req, MAX_SIGN_IN_BYTES, UPLOAD_SILENCE_MS));
    if (asked.attempt === undefined) throw new Refusal(400, "`attempt` is missing.");
    const { identity, token } = acceptCode(asked, "app", res);
    give(res, 200, { token, account: accountOf(identity, identity.expiresAt) });
  }

  /**
   * `POST`: a person's token, or a code, for a session. `GET`: whose it is. `DELETE`: ends it.
   */
  async function answerSession(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method === "GET") {
      const asker = askerOf(req);
      if (asker === null) throw NOT_SIGNED_IN();
      checkPage(req, asker, false);
      spend(asker.identity);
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
    const asked = signInOf(await readBody(req, MAX_SIGN_IN_BYTES, UPLOAD_SILENCE_MS));
    if (asked.code === undefined) return openSession(res, ownerOfToken(asked.token));
    const { identity } = acceptCode(asked, "browser", res);
    // This browser had a device of its own, whose cookie is written over: nothing has it any more.
    const former = store.resumeSession(cookieOf(req, SESSION_COOKIE) ?? "");
    if (former !== null && former.credentialId !== identity.credentialId) store.endSession(former);
    openSession(res, identity);
  }

  function ownerOfToken(token: string | undefined): Identity {
    const identity = store.authenticate(token ?? "");
    if (identity === null) throw NOT_SIGNED_IN();
    if (identity.principal.kind !== "person") {
      throw new Refusal(
        403,
        "This credential is an agent's: it calls the MCP, and opens no session.",
      );
    }
    spend(identity);
    return identity;
  }

  function openSession(res: ServerResponse, identity: Identity): void {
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
      const { status, message, headers, reason } = refusalOf(error);
      if (res.headersSent || res.destroyed) return void res.destroy();
      // As an MCP client reads it.
      const why = reason === undefined ? {} : { data: { reason } };
      const body = JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32000, message, ...why },
        id: null,
      });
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

/** What someone signs in with: `code`, when there is one, else `token`. */
type SignIn = { token?: string; code?: string; attempt?: string };
/** What the client that uses a code makes, to be known again: it is random, so any of this length. */
const ATTEMPT = /^[\w-]{32,128}$/;

function signInOf(body: Uint8Array): SignIn {
  let asked: Record<string, unknown> | null;
  try {
    asked = JSON.parse(Buffer.from(body).toString("utf8")) as typeof asked;
  } catch {
    return {};
  }
  const { token, code, attempt } = asked ?? {};
  return {
    ...(typeof token === "string" ? { token } : {}),
    // One that is not a code gives nothing, as one never given.
    ...(code === undefined ? {} : { code: (typeof code === "string" && readCode(code)) || "" }),
    ...(attempt === undefined ? {} : { attempt: typeof attempt === "string" ? attempt : "" }),
  };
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
