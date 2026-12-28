// The network of `createSyncClient` on real sockets, as `packages/ui/src/sync.ts` gives it to a page.

import { SYNC_SOCKET_PATH, type SyncTransport } from "@opendesign/core";

/** `headers`: what a browser sends of itself, a session's cookie included. */
export function socketTransport(
  origin: string,
  headers: Record<string, string> = {},
): SyncTransport {
  return {
    open(events) {
      const socket = new WebSocket(origin.replace("http", "ws") + SYNC_SOCKET_PATH, { headers });
      socket.addEventListener("open", () => events.opened());
      socket.addEventListener("message", ({ data }) => events.received(String(data)));
      socket.addEventListener("close", () => events.closed());
      return {
        send: (text) => socket.send(text),
        close: () => socket.close(),
        unsent: () => socket.bufferedAmount,
      };
    },
    async get(path) {
      const response = await fetch(origin + path, { headers });
      return { status: response.status, body: await response.text() };
    },
  };
}

/** Waits for `true`, and fails after 20 s. */
export async function until(check: () => boolean | Promise<boolean>): Promise<void> {
  const end = Date.now() + 20_000;
  // oxlint-disable-next-line no-await-in-loop -- asked again until it is so
  while (!(await check())) {
    if (Date.now() > end) throw new Error("It did not come.");
    // oxlint-disable-next-line no-await-in-loop -- asked again until it is so
    await Bun.sleep(5);
  }
}
