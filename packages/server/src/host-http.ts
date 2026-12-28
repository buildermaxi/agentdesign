import {
  MAX_IMAGE_BYTES,
  HOST_EVENTS_PATH,
  HOST_LISTS,
  HOST_PATH,
  hostActionPath,
  type HostList,
} from "@opendesign/core";
import type { AddedImage, ImageFailure } from "@opendesign/mcp";
import type { IncomingMessage, ServerResponse } from "node:http";
import { errorMessage } from "./atomic-write.ts";
import {
  type ActionHandlers,
  type HostAction,
  type HostIdentity,
  IMAGE_BYTES_ACTION,
  isHostAction,
  readActionInput,
} from "./host-protocol.ts";
import { LOCAL_CALLER, type SyncCaller } from "./sync-hub.ts";

/**
 * What a program of this machine asks a server beside the views (`host-protocol.ts`): which one it
 * is, what changed in its lists, and the actions on files. Every action has the rights of whoever
 * runs the server, as the MCP on the same port, so no page of a browser gets one, the server's own
 * included: a page only shows. A remote server has those of a project alone, for the app of someone
 * it let in (`remote-project.ts`).
 */
export type HostRoutes = {
  takes(path: string): boolean;
  answer(
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    caller?: SyncCaller,
  ): Promise<void>;
  /** One of its lists is not what it was: said to who listens, once for a burst. */
  changed(list: HostList): void;
  close(): void;
};

export type HostRoutesOptions = {
  identity: HostIdentity;
  /** Those of `caller`, whose access is asked again before each write and each answer. */
  actions: ActionHandlers | ((caller: SyncCaller) => ActionHandlers);
  /** Keeps an image sent as its bytes. None for a host that takes it elsewhere. */
  addImage?(bytes: Uint8Array): Promise<AddedImage | ImageFailure>;
  /**
   * How often who listens is told that the link is up. None on one machine, where a link that is
   * dead ends.
   */
  aliveMs?: number;
  /** The words of an action that failed, as whoever asked may read them: as they are by default. */
  say?(message: string): string;
  /** How long a change waits to be said. */
  delayMs?: number;
};

/** The most an action is given: text, which names files. */
const MAX_INPUT_BYTES = 4 * 1024 * 1024;
const CHANGE_DELAY_MS = 100;
const ACTIONS_PATH = hostActionPath("");
/** A comment of the stream: it names no list. */
const ALIVE = ":\n\n";

export function createHostRoutes(options: HostRoutesOptions): HostRoutes {
  const { identity, actions, addImage, aliveMs, delayMs = CHANGE_DELAY_MS } = options;
  const listeners = new Map<ServerResponse, SyncCaller>();
  const changes = new Set<HostList>();
  let telling: ReturnType<typeof setTimeout> | undefined;

  function tell(): void {
    telling = undefined;
    const said = HOST_LISTS.filter((list) => changes.has(list)).map((list) => `data: ${list}\n\n`);
    changes.clear();
    for (const [res, caller] of listeners) {
      if (caller.may()) res.write(said.join(""));
      else res.end();
    }
  }

  async function act(
    req: IncomingMessage,
    res: ServerResponse,
    name: string,
    caller: SyncCaller,
  ): Promise<void> {
    if (req.method !== "POST") return say(res, 405, "Only POST.");
    if (name === IMAGE_BYTES_ACTION && addImage !== undefined) {
      const bytes = await bodyOf(req, MAX_IMAGE_BYTES);
      if (bytes === null) return say(res, 413, "The image is too large.");
      const added = await addImage(bytes);
      return give(
        res,
        added.ok
          ? { ok: true, src: added.src, width: added.width, height: added.height }
          : { ok: false, message: added.message },
      );
    }
    const handlers = typeof actions === "function" ? actions(caller) : actions;
    const handler = isHostAction(name) ? handlers[name] : undefined;
    if (handler === undefined) return say(res, 404, "This server has no such action.");
    const body = await bodyOf(req, MAX_INPUT_BYTES);
    if (body === null) return say(res, 413, "The input is too large.");
    const input = readActionInput(name as HostAction, parsed(body));
    if (input === undefined) return say(res, 400, "That is no input of this action.");
    // Its input was read as this action's.
    const done = await (handler as (input: unknown) => Promise<unknown>)(input);
    if (caller.may()) give(res, done);
    else say(res, 403, "Your access ended.");
  }

  return {
    takes: (path) =>
      path === HOST_PATH || path === HOST_EVENTS_PATH || path.startsWith(ACTIONS_PATH),
    async answer(req, res, path, caller = LOCAL_CALLER) {
      if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
        return say(res, 403, "This is for the programs of this machine, not for a page.");
      }
      if (path.startsWith(ACTIONS_PATH)) {
        try {
          await act(req, res, path.slice(ACTIONS_PATH.length), caller);
        } catch (error) {
          console.error("An action failed:", error);
          if (res.headersSent) res.destroy();
          else {
            const message = errorMessage(error);
            say(res, 500, options.say?.(message) ?? message);
          }
        }
        return;
      }
      if (req.method !== "GET") return say(res, 405, "Only GET.");
      // It may have waited for its turn since it was let in.
      if (!caller.may()) return say(res, 403, "Your access ended.");
      if (path === HOST_PATH) return give(res, identity);
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.flushHeaders();
      // A proxy may hold the headers back until something follows them.
      if (aliveMs !== undefined) res.write(ALIVE);
      listeners.set(res, caller);
      const alive =
        aliveMs === undefined ? undefined : setInterval(() => res.write(ALIVE), aliveMs).unref();
      res.on("close", () => {
        clearInterval(alive);
        listeners.delete(res);
      });
    },
    changed(list) {
      changes.add(list);
      telling ??= setTimeout(tell, delayMs);
    },
    close() {
      clearTimeout(telling);
      for (const res of listeners.keys()) res.end();
      listeners.clear();
    },
  };
}

/** The body of a request, or `null` past `limit` bytes: what is left of it is not read. */
async function bodyOf(req: IncomingMessage, limit: number): Promise<Uint8Array | null> {
  if (Number(req.headers["content-length"] ?? 0) > limit) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.byteLength;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function parsed(body: Uint8Array): unknown {
  try {
    return JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    return undefined;
  }
}

function give(res: ServerResponse, value: unknown): void {
  res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}

function say(res: ServerResponse, status: number, message: string): void {
  // What was not read of the request is not waited for.
  res.writeHead(status, {
    "content-type": "text/plain",
    "cache-control": "no-store",
    ...(status === 413 ? { connection: "close" } : {}),
  });
  res.end(message);
}
