import type { MainMessage, RendererMessage, SyncSocket, SyncSocketEvents } from "@opendesign/core";

/** The sockets of a page to the server, opened here for it: a page has no network of its own. */
export type PageLinks = {
  receive(message: Extract<RendererMessage, { type: `link-${string}` }>): void;
  /** The page went: so do they. */
  close(): void;
};

export type PageLinksOptions = {
  /** Opens one to the server the window reaches; `null` while there is none. */
  open(events: SyncSocketEvents): SyncSocket | null;
  send(message: MainMessage): void;
};

export function createPageLinks({ open, send }: PageLinksOptions): PageLinks {
  const sockets = new Map<number, SyncSocket>();
  return {
    receive(message) {
      const { link } = message;
      switch (message.type) {
        case "link-open": {
          // One name, one socket: another would answer in its place.
          if (sockets.has(link)) return;
          const mine = () => sockets.get(link) === socket;
          const socket = open({
            opened: () => mine() && send({ type: "link-opened", link }),
            received: (text) => mine() && send({ type: "link-text", link, text }),
            closed() {
              if (!mine()) return;
              sockets.delete(link);
              send({ type: "link-closed", link });
            },
          });
          if (socket === null) send({ type: "link-closed", link });
          else sockets.set(link, socket);
          return;
        }
        case "link-text":
          sockets.get(link)?.send(message.text);
          return;
        case "link-close": {
          const socket = sockets.get(link);
          sockets.delete(link);
          socket?.close();
        }
      }
    },
    close() {
      for (const socket of sockets.values()) socket.close();
      sockets.clear();
    },
  };
}
