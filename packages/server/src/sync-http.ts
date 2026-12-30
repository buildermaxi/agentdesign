import {
  agentReadsAnswer,
  assetHash,
  type HostResource,
  MAX_SYNC_MESSAGE_LENGTH,
  parseHostResource,
  parseSyncResource,
  SYNC_PATH,
  SYNC_SOCKET_PATH,
  type SyncSnapshot,
} from "@opendesign/core";
import { type HttpMount, refuseUpgrade } from "@opendesign/mcp";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { type WebSocket, WebSocketServer } from "ws";
import type { ServedDocument } from "./document.ts";
import type { HostRoutes } from "./host-http.ts";
import type { HostLists } from "./host-lists.ts";
import type { Library } from "./library.ts";
import { pageHeaders, type PageFiles, pageSecurityPolicy } from "./page-files.ts";
import { LOCAL_CALLER, type SyncCaller, type SyncConnection, type SyncHub } from "./sync-hub.ts";

/** A view that reads slower than this much is waiting has its link cut: it resumes, or reads again. */
const MAX_WAITING_BYTES = 64 * 1024 * 1024;
/** How long a view told that its link is over may take to close it. */
const CLOSE_GRACE_MS = 5_000;
/** Said to every view as the server stops (RFC 6455, "going away"). */
const GOING_AWAY = 1001;
const ACCESS_ENDED = "Your access to this project ended.";
/**
 * How long an image the document does not show is looked for again before it is refused. A view shows
 * its own change at once and asks for its image on another connection than the change goes on: under
 * load, the image is asked for first.
 */
const IMAGE_WAITS_MS = [20, 50, 100, 200, 400];

/** What a caller's socket is held to, for a host that others than this machine's programs reach. */
export type SocketTenant = SyncCaller & {
  /** Counts a message of its own: how long to wait before the next is read, in ms. */
  received(): number;
  /** End the view on revocation, or reconnect it to negotiate a changed grant. */
  opened(end: () => void, reconnect: () => void): void;
  closed(): void;
};

/** An `HttpMount` that can also be told who asks. */
export type SyncMount = Omit<HttpMount, "request" | "upgrade"> & {
  request(req: IncomingMessage, res: ServerResponse, caller?: SyncCaller): void;
  upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, tenant?: SocketTenant): void;
};

export type SyncMountOptions = {
  resources: Pick<Library, "image" | "has">;
  /** One that is not there is not found. */
  lists: Partial<HostLists>;
  /** The page itself; `null` when it is not built, or handed out elsewhere. */
  page: PageFiles | null;
  /** What a program asks beside. */
  host?: HostRoutes;
};

/**
 * The network of `hub`: its sockets, the documents and images its views read, what a page shows
 * apart from them (`host-lists.ts`), and that page. Who may reach it is the host's to check, as for
 * the MCP endpoint (`startMcpServer`). A document is only given to a view of it, and an image only
 * when that document uses it.
 */
export function createSyncMount(hub: SyncHub, options: SyncMountOptions): SyncMount {
  const { resources, lists, page } = options;
  const sockets = new WebSocketServer({
    noServer: true,
    // In bytes, where the limit is in characters: at most three each.
    maxPayload: 3 * MAX_SYNC_MESSAGE_LENGTH,
    perMessageDeflate: false,
  });
  function serve(socket: WebSocket, raw: Duplex, caller: SyncCaller, tenant?: SocketTenant): void {
    const connection: SyncConnection = hub.connect(
      {
        send(message) {
          socket.send(JSON.stringify(message));
          if (socket.bufferedAmount > MAX_WAITING_BYTES) socket.terminate();
        },
        close() {
          socket.close();
          // One that never answers would stay open, and be read, for as long as it likes.
          setTimeout(() => socket.terminate(), CLOSE_GRACE_MS).unref();
        },
        received: () => (raw as Socket).bytesRead,
      },
      caller,
    );
    tenant?.opened(connection.accessEnded, connection.closed);
    let reading: ReturnType<typeof setTimeout> | undefined;
    socket.on("message", (data, binary) => {
      // One buffer: the default of `binaryType`. Bytes are no message of the protocol.
      connection.receive(binary ? "" : (data as Buffer).toString("utf8"));
      const wait = tenant?.received() ?? 0;
      if (wait === 0) return;
      // Not dropped: read later, and the sender's network holds the rest. What came with this one is
      // not held back, but adds to the wait.
      socket.pause();
      clearTimeout(reading);
      reading = setTimeout(() => socket.resume(), wait);
      reading.unref();
    });
    socket.on("close", () => {
      clearTimeout(reading);
      tenant?.closed();
      connection.closed();
    });
    // A frame that breaks the rules: the socket closes, which is told above.
    socket.on("error", () => undefined);
  }

  /** The images of each document a view asked one of, at the change it was then. */
  const images = new WeakMap<ServedDocument, { revision: number; hashes: ReadonlySet<string> }>();
  /**
   * The images the document shows. One its text only names is none of them. `asked`: one that a view
   * may show already, though the change that adds it is still being saved: not known, it is looked
   * for again once that change is done.
   */
  async function imagesOf(document: ServedDocument, asked?: string): Promise<ReadonlySet<string>> {
    const known = images.get(document);
    if (known?.revision === document.revision && (asked === undefined || known.hashes.has(asked))) {
      return known.hashes;
    }
    const { revision, references } = (await document.assets()) ?? { revision: 0, references: [] };
    const hashes = new Set(references.map((src) => assetHash(src) ?? ""));
    images.set(document, { revision, hashes });
    return hashes;
  }

  async function answer(
    req: IncomingMessage,
    res: ServerResponse,
    caller: SyncCaller,
  ): Promise<void> {
    const target = req.url ?? "";
    const path = target.split("?", 1)[0] ?? "";
    if (options.host?.takes(path) === true) return options.host.answer(req, res, path, caller);
    if (req.method !== "GET") return refuse(res, 405, "Only GET.");
    if (!path.startsWith(SYNC_PATH)) return givePage(req, res, path);
    // An image or a script of another site's page asks with no `Origin`: a browser says so here.
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") {
      return refuse(res, 403, "Only this server's own page may ask for this.");
    }
    const listed = parseHostResource(target);
    if (listed !== undefined) return giveListed(res, listed, caller);
    const asked = parseSyncResource(target);
    if (asked === undefined) return refuse(res, 404, "Nothing is here.");
    const found = hub.documentFor(asked, caller);
    if (!found.ok) {
      return found.reason === "unknown-view"
        ? refuse(res, 403, "No such view of this document.")
        : refuse(res, 409, "The file was read again: this opening of it is over.");
    }
    const { document } = found;
    if (asked.kind === "snapshot") {
      const read = await document.snapshot();
      if (!caller.may()) return refuse(res, 403, ACCESS_ENDED);
      if (read === null) return refuse(res, 409, "The document was closed.");
      const { environmentId: environment, documentId, generation } = document;
      const snapshot: SyncSnapshot = { environment, document: documentId, generation, ...read };
      return giveJson(res, snapshot);
    }
    let used = await imagesOf(document, asked.kind === "image" ? asked.hash : undefined);
    if (asked.kind === "image") {
      for (const ms of IMAGE_WAITS_MS) {
        if (used.has(asked.hash)) break;
        // oxlint-disable-next-line no-await-in-loop -- looked for again a moment later
        await new Promise((resolve) => setTimeout(resolve, ms));
        if (!caller.may()) return refuse(res, 403, ACCESS_ENDED);
        // oxlint-disable-next-line no-await-in-loop -- after that moment, one look
        used = await imagesOf(document, asked.hash);
      }
    }
    if (asked.kind === "missing-images") {
      const missing = await Promise.all(
        [...used].map(async (hash) => ((await resources.has(hash)) ? [] : [hash])),
      );
      return caller.may() ? giveJson(res, missing.flat()) : refuse(res, 403, ACCESS_ENDED);
    }
    const image = used.has(asked.hash) ? await resources.image(asked.hash) : null;
    return caller.may() ? giveFile(res, image) : refuse(res, 403, ACCESS_ENDED);
  }

  async function giveListed(
    res: ServerResponse,
    { list, hash }: HostResource,
    caller: SyncCaller,
  ): Promise<void> {
    if (hash === null) {
      const listed =
        list === "work" ? await lists.work?.().then(agentReadsAnswer) : await lists[list]?.();
      if (!caller.may()) return refuse(res, 403, ACCESS_ENDED);
      return listed === undefined ? refuse(res, 404, "Nothing is here.") : giveJson(res, listed);
    }
    const file = await listedFile(list, hash);
    return caller.may() ? giveFile(res, file) : refuse(res, 403, ACCESS_ENDED);
  }

  async function listedFile(list: HostResource["list"], hash: string) {
    if (list === "library") return (await lists.libraryImage?.(hash)) ?? null;
    const bytes = await (list === "files" ? lists.thumbnail?.(hash) : lists.font?.(hash));
    if (bytes === undefined || bytes === null) return null;
    return { type: list === "files" ? "image/png" : "application/octet-stream", bytes };
  }

  function givePage(req: IncomingMessage, res: ServerResponse, path: string): void {
    if (page === null) return refuse(res, 404, "This server has no page.");
    const file = page.get(path);
    if (file === undefined) return refuse(res, 404, "Nothing is here.");
    // `Host` is one of this server's two names: checked before.
    const policy = pageSecurityPolicy(`http://${req.headers.host ?? ""}`);
    for (const [name, value] of Object.entries(pageHeaders(policy))) res.setHeader(name, value);
    give(res, file.type, "no-store", file.bytes);
  }

  return {
    serves: (path) =>
      path === SYNC_PATH ||
      path.startsWith(`${SYNC_PATH}/`) ||
      path === "/" ||
      page?.has(path) === true,
    request(req, res, caller = LOCAL_CALLER) {
      answer(req, res, caller).catch((error: unknown) => {
        console.error("A view's request failed:", error);
        if (!res.headersSent) refuse(res, 500, "The server failed to answer.");
        else res.destroy();
      });
    },
    upgrade(req, socket, head, tenant) {
      if (req.url !== SYNC_SOCKET_PATH) return refuseUpgrade(socket, 404, "Nothing is here.");
      // With no tenant, the page this server handed out is one of this machine's programs: a page of
      // another origin, which a browser names on every WebSocket, was refused before this.
      const caller = tenant ?? LOCAL_CALLER;
      sockets.handleUpgrade(req, socket, head, (opened) => serve(opened, socket, caller, tenant));
    },
    async close() {
      options.host?.close();
      const ended = [...sockets.clients].map(async (socket) => {
        const closed = new Promise<void>((resolve) => socket.once("close", () => resolve()));
        socket.close(GOING_AWAY);
        // A client that does not answer holds the server no longer than this.
        const timer = setTimeout(() => socket.terminate(), 1000);
        await closed;
        clearTimeout(timer);
      });
      await Promise.all(ended);
      sockets.close();
    },
  };
}

const giveJson = (res: ServerResponse, value: unknown) =>
  give(res, "application/json", "no-store", Buffer.from(JSON.stringify(value)));

/** One named by its content: it never changes. Kept by the view's own browser only. */
function giveFile(res: ServerResponse, file: { type: string; bytes: Uint8Array } | null): void {
  if (file === null) return refuse(res, 404, "No such file is used here, or it is missing.");
  give(res, file.type, "private, max-age=31536000, immutable", file.bytes);
}

function give(res: ServerResponse, type: string, cache: string, body: Uint8Array): void {
  res.writeHead(200, {
    "content-type": type,
    "content-length": body.byteLength,
    "cache-control": cache,
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
  });
  res.end(body);
}

function refuse(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "text/plain", "cache-control": "no-store" });
  res.end(message);
}
