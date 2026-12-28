import type { SyncServerMessage, SyncTransport, Timers } from "@opendesign/core";
import type { Host } from "./host.ts";

type Message = { type: string };
/** Told of each message as it leaves and as it arrives: the trace of a run. */
export type LinkEvent = {
  what: "sent" | "arrived" | "lost";
  to: "host" | "view";
  message: Message;
  bytes: number;
};

export type Link = {
  /** What a `SyncClient` takes for its network. */
  transport: SyncTransport;
  /** Cuts the link: what is on its way is lost, and no other can be made until `restore`. */
  drop(): void;
  /** The client makes another link when it tries again: up to `RETRY_MS` later, or more. */
  restore(): void;
};

/**
 * A network between a view and `host`, in one page: each message travels as text, in order, and
 * takes `delayMs`. `drop` loses those on their way.
 */
export function createLink({
  delayMs,
  timers,
  host,
  onEvent,
}: {
  delayMs: number;
  timers: Timers;
  host: Host;
  onEvent?: (event: LinkEvent) => void;
}): Link {
  let up = true;
  let cut: (() => void) | null = null;

  return {
    transport: {
      open(events) {
        let open = true;
        function close(): void {
          if (!open) return;
          open = false;
          cut = null;
          host.disconnected();
          timers.setTimeout(() => events.closed(), 0);
        }
        function carry(to: "host" | "view", text: string, arrive: () => void): void {
          const event = { to, message: JSON.parse(text) as Message, bytes: text.length };
          onEvent?.({ what: open ? "sent" : "lost", ...event });
          if (!open) return;
          // Those due at the same time run in the order they were set.
          timers.setTimeout(() => {
            onEvent?.({ what: open ? "arrived" : "lost", ...event });
            if (open) arrive();
          }, delayMs);
        }
        timers.setTimeout(() => {
          if (!up) return close();
          if (!open) return;
          cut = close;
          host.connect((message: SyncServerMessage) => {
            const text = JSON.stringify(message);
            carry("view", text, () => events.received(text));
          });
          events.opened();
        }, delayMs);
        return {
          send: (text) => carry("host", text, () => host.receive(JSON.parse(text))),
          close,
        };
      },
      async get() {
        await new Promise<void>((resolve) => void timers.setTimeout(resolve, 2 * delayMs));
        return { status: 200, body: host.snapshot() };
      },
    },
    drop() {
      up = false;
      cut?.();
    },
    restore() {
      up = true;
    },
  };
}
