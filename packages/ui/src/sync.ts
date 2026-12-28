import {
  createSyncClient,
  SYNC_SOCKET_PATH,
  type SyncClient,
  type SyncClientOptions,
  type SyncTransport,
} from "@opendesign/core";

/**
 * Follows a document of the host at `base` (`http://127.0.0.1:7431`, or a project of a remote one,
 * `https://design.example.com/projects/<id>`, signed in there) with the network of the page,
 * the same in Electron and in a browser. What the client does is `core`'s (`sync-client.ts`).
 */
export function connectDocument(
  base: string,
  options: Omit<SyncClientOptions, "transport" | "timers">,
): SyncClient {
  return createSyncClient({
    ...options,
    transport: pageTransport(base),
    timers: {
      setTimeout: (run, ms) => setTimeout(run, ms),
      clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
    },
  });
}

function pageTransport(base: string): SyncTransport {
  const at = (path: string) => new URL(base.replace(/\/$/, "") + path);
  return {
    open(events) {
      const url = at(SYNC_SOCKET_PATH);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const socket = new WebSocket(url);
      socket.addEventListener("open", () => events.opened());
      socket.addEventListener("message", ({ data }) => events.received(String(data)));
      // An `error` is always followed by this.
      socket.addEventListener("close", () => events.closed());
      return {
        send: (text) => socket.send(text),
        close: () => socket.close(),
        unsent: () => socket.bufferedAmount,
      };
    },
    async get(path) {
      const response = await fetch(at(path));
      return { status: response.status, body: await response.text() };
    },
  };
}
