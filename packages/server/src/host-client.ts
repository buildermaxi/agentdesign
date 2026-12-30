import {
  HOST_EVENTS_PATH,
  HOST_LISTS,
  HOST_PATH,
  hostActionPath,
  type HostList,
  hostListPath,
  isInFront,
  MAX_SYNC_MESSAGE_LENGTH,
  readRefusal,
  SYNC_BEAT_MS,
  SYNC_SOCKET_PATH,
  type SyncSocket,
  type SyncSocketEvents,
} from "@opendesign/core";
import { Agent, type IncomingMessage, request, type RequestOptions } from "node:http";
import { Agent as TlsAgent, request as requestTls } from "node:https";
import { WebSocket } from "ws";
import {
  type ActionInput,
  type ActionOutput,
  type AddedImage,
  type HostAction,
  type HostIdentity,
  IMAGE_BYTES_ACTION,
  readIdentity,
} from "./host-protocol.ts";

/**
 * What asks an agentdesign server (`host-http.ts`) for a program: the app's own server, one of this
 * machine it joined, or a project of one elsewhere (`remote-client.ts`). The server is trusted as far as its own files go, not further: what it answers is shown,
 * never run.
 */
export type HostClient = {
  /**
   * What its addresses begin with, e.g. `http://127.0.0.1:7431`, or
   * `https://design.example.com/projects/<id>`.
   */
  readonly address: string;
  /** Which server is there now, or why that is no agentdesign. */
  identity(timeoutMs?: number): Promise<{ ok: true; identity: HostIdentity } | NotThere>;
  /** Runs an action. `null`: this server has no such one. Throws when it failed to answer. */
  act<A extends HostAction>(action: A, input: ActionInput<A>): Promise<ActionOutput<A> | null>;
  addImage(bytes: Uint8Array): Promise<AddedImage>;
  /** A list as JSON, or `null` when this server has none. */
  list(list: HostList): Promise<unknown>;
  /** Any `GET` of the server, as it answers. */
  get(target: string): Promise<{ status: number; type: string; bytes: Uint8Array }>;
  /** A socket for a view of a document. */
  open(events: SyncSocketEvents): SyncSocket;
  /**
   * Tells which lists change, until the function given is called. `ended`: the server went, or
   * stopped saying.
   */
  listen(changed: (list: HostList) => void, ended: () => void): () => void;
};

/**
 * `nothing`: no server answers there now. `other`: a program does, and is no agentdesign server. Of
 * one elsewhere alone: `signed-out`, the credential is not valid, or there is none; `no-access`, it
 * opens nothing there; `elsewhere`, another sign-in page is in front of the server.
 */
export type NotThere = {
  ok: false;
  reason: "nothing" | "other" | "signed-out" | "no-access" | "elsewhere";
  /** With `nothing`: it was reached, or what is in front of it, which said that it failed. */
  reached?: true;
  message: string;
};

export type HostClientOptions = {
  /** The server is on another machine: what is sent with each request, as it is then. */
  far?: { headers(): Readonly<Record<string, string>> };
};

/** How long a program at an address may take to say which it is. */
const IDENTITY_TIMEOUT_MS = 3000;
/** The same for one elsewhere, and how long it may say nothing in the middle of an answer. */
export const FAR_TIMEOUT_MS = 20_000;
/** It says that it is there more often than that, to who listens (`aliveMs`). */
const FAR_SILENCE_MS = SYNC_BEAT_MS * 3;
/** The connections kept to one elsewhere: each costs several round trips to make. */
const FAR_CONNECTIONS = 16;
const MAX_IDENTITY_BYTES = 64 * 1024;

/** Asks for `target`, an address below the one of the server. `anonymous`: it does not say who asks. */
export type Ask = (
  target: string,
  options?: RequestOptions & { anonymous?: boolean },
  body?: Uint8Array,
) => Promise<IncomingMessage>;

/** The requests to `address`. */
export function asking(address: string, { far }: HostClientOptions = {}): Ask {
  const tls = address.startsWith("https:");
  const send = tls ? requestTls : request;
  const kept =
    far && new (tls ? TlsAgent : Agent)({ keepAlive: true, maxSockets: FAR_CONNECTIONS });
  return function ask(target, { anonymous = false, ...options } = {}, body) {
    return new Promise((resolve, reject) => {
      const reads = (options.method ?? "GET") === "GET";
      const req = send(
        new URL(address + target),
        {
          // On one machine, a connection each: one kept for the next would be found cut by a server
          // that ended since. For what changes something, everywhere.
          agent: (reads && kept) || false,
          ...(far === undefined ? {} : { timeout: FAR_TIMEOUT_MS }),
          ...options,
          headers: { ...(anonymous ? {} : far?.headers()), ...options.headers },
        },
        resolve,
      );
      req.on("timeout", () => req.destroy(new Error("The server stopped answering.")));
      req.on("error", (error) => {
        // It was cut as it was taken again: a read is asked anew, once.
        if (reads && req.reusedSocket)
          ask(target, { ...options, anonymous, agent: false }, body).then(resolve, reject);
        else reject(error);
      });
      req.end(body);
    });
  };
}

export function createHostClient(address: string, options: HostClientOptions = {}): HostClient {
  const { far } = options;
  const open = asking(address, options);

  async function post(name: string, type: string, body: Uint8Array): Promise<unknown> {
    const res = await open(
      hostActionPath(name),
      { method: "POST", headers: { "content-type": type, "content-length": body.byteLength } },
      body,
    );
    const answer = (await read(res)).toString("utf8");
    const { statusCode = 500 } = res;
    if (statusCode === 200) return JSON.parse(answer);
    const said = wordsOf(answer);
    // A server elsewhere answers 404 for a project one has no access to as well, in its own words.
    if (statusCode === 404 && said === null) return null;
    if (said !== null) throw new Error(said);
    // A page of what is in front of it is no word of the server's.
    const passed = far === undefined || !/^\s*(?:<|$)/.test(answer);
    throw new Error(passed ? answer : whyRefused(address, statusCode, answer).message);
  }

  return {
    address,
    async identity(timeoutMs = far === undefined ? IDENTITY_TIMEOUT_MS : FAR_TIMEOUT_MS) {
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        const res = await open(HOST_PATH, { signal });
        const body = (await read(res, MAX_IDENTITY_BYTES)).toString("utf8");
        const { statusCode = 500 } = res;
        const identity = statusCode === 200 ? readIdentity(parsed(body)) : undefined;
        if (identity !== undefined) return { ok: true, identity };
        if (far !== undefined) return whyRefused(address, statusCode, body);
        return other(`${address} is not an agentdesign server.`);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (far !== undefined) {
          return { ok: false, reason: "nothing", message: `${address} does not answer.` };
        }
        // Bun, which runs the tests, has a name of its own for it.
        if (code === "ECONNREFUSED" || code === "ConnectionRefused") {
          return { ok: false, reason: "nothing", message: `Nothing listens at ${address}.` };
        }
        return other(`${address} did not say which program it is.`);
      }
    },
    async act(action, input) {
      const body = Buffer.from(JSON.stringify(input));
      // What it answers is this build's own type: the identity was checked first.
      return (await post(action, "application/json", body)) as never;
    },
    addImage: async (bytes) =>
      ((await post(
        IMAGE_BYTES_ACTION,
        "application/octet-stream",
        bytes,
      )) as AddedImage | null) ?? {
        ok: false,
        message: "This server takes no image.",
      },
    async list(list) {
      const res = await open(hostListPath(list));
      const body = (await read(res)).toString("utf8");
      if (res.statusCode === 404) return null;
      if (res.statusCode !== 200) throw new Error(body);
      return JSON.parse(body);
    },
    async get(target) {
      const res = await open(target);
      const bytes = new Uint8Array(await read(res));
      const type = res.headers["content-type"] ?? "application/octet-stream";
      return { status: res.statusCode ?? 500, type, bytes };
    },
    open(events) {
      const socket = new WebSocket(address.replace(/^http/, "ws") + SYNC_SOCKET_PATH, {
        ...(far === undefined ? {} : { headers: far.headers(), handshakeTimeout: FAR_TIMEOUT_MS }),
        perMessageDeflate: false,
        // In bytes, where the limit is in characters: at most three each.
        maxPayload: 3 * MAX_SYNC_MESSAGE_LENGTH,
      });
      socket.on("open", () => events.opened());
      socket.on("message", (data) => events.received((data as Buffer).toString("utf8")));
      socket.on("close", () => events.closed());
      // Told by `close`, which follows it.
      socket.on("error", () => undefined);
      return {
        send: (text) => socket.send(text),
        close: () => socket.close(),
        unsent: () => socket.bufferedAmount,
      };
    },
    listen(changed, ended) {
      let stopped = false;
      let stream: IncomingMessage | null = null;
      const end = () => {
        if (stopped) return;
        stopped = true;
        ended();
      };
      open(HOST_EVENTS_PATH, far === undefined ? {} : { timeout: FAR_SILENCE_MS }).then(
        (res) => {
          if (stopped) return res.destroy();
          if (res.statusCode !== 200) {
            res.destroy();
            return end();
          }
          stream = res;
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            text += chunk;
            const messages = text.split("\n\n");
            text = messages.pop() ?? "";
            for (const message of messages) {
              const list = HOST_LISTS.find((one) => message === `data: ${one}`);
              if (list !== undefined && !stopped) changed(list);
            }
          });
          res.on("error", end);
          res.on("close", end);
        },
        () => end(),
      );
      return () => {
        stopped = true;
        stream?.destroy();
      };
    },
  };
}

/** A server's own words, as an MCP client reads them; `null` for what is none of its refusals. */
function wordsOf(body: string): string | null {
  const error = (parsed(body) as { error?: { message?: unknown } } | null | undefined)?.error;
  return typeof error?.message === "string" ? error.message : null;
}

/**
 * What a server elsewhere, or what is in front of it, answers in place of what it was asked.
 * `wanted`: what should be at `address`.
 */
export function whyRefused(
  address: string,
  status: number,
  body: string,
  wanted = "a project of an agentdesign server",
): NotThere {
  const said = readRefusal(body);
  const refused = (reason: NotThere["reason"], message: string): NotThere => ({
    ok: false,
    reason,
    message,
  });
  if (isInFront(status, body)) {
    return refused(
      "elsewhere",
      `Something in front of ${new URL(address).host} asks for a sign-in or a check of its own ` +
        `(HTTP ${status}), which this app cannot pass. Ask the server's owner to remove it: ` +
        "agentdesign signs people in itself.",
    );
  }
  if (status === 401 && said !== undefined) return refused("signed-out", said);
  if ((status === 403 || status === 404) && said !== undefined) return refused("no-access", said);
  if (status >= 500 || status === 408 || status === 429) {
    const why = `${address} does not answer: ${said ?? `HTTP ${status}.`}`;
    return { ...refused("nothing", why), reached: true };
  }
  return other(`${address} is not ${wanted}.`);
}

const other = (message: string): NotThere => ({ ok: false, reason: "other", message });

export async function read(res: IncomingMessage, limit = Infinity): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > limit) throw new Error("The answer is too long.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
