import type { InstalledFonts } from "@opendesign/core";
import type {
  AgentsAddress,
  AppHost,
  AppHostSettings,
  Discarded,
  NativeSide,
  Unsaved,
} from "./app-host.ts";
import { errorMessage } from "./atomic-write.ts";
import type { HostDocument } from "./host-protocol.ts";

/**
 * What the app's two processes say to each other alone (#268), over the channel Electron gives them:
 * how the server starts and ends, and what only the process with the window can do. What any client
 * of a server may ask goes through its address, the same for one the app only joined.
 */

/** An end of the channel: each message is a structured clone. */
export type ChannelPort = {
  postMessage(message: unknown): void;
  onMessage(listener: (message: unknown) => void): void;
};

/** What the server asks of the window's process, and is answered. */
export type Asked = {
  [K in "capture" | "measure" | "accessibility" | "print"]: NativeSide["renderer"][K];
} & Pick<NativeSide, "shrink" | "trash" | "agentOpened" | "settle">;

export type ToServer =
  | { type: "start"; settings: AppHostSettings }
  | { type: "shown"; document: string | null }
  | { type: "installed-fonts"; result: InstalledFonts }
  | { type: "quit"; discard: readonly Discarded[] }
  | { type: "answer"; id: number; value: unknown }
  | { type: "failure"; id: number; message: string };

export type ToApp =
  | { type: "started"; server: StartedServer }
  | { type: "not-started"; message: string }
  | { type: "ask"; id: number; what: keyof Asked; input: unknown }
  | { type: "resume"; document: HostDocument }
  | { type: "closed"; document: HostDocument; message: string }
  | { type: "report"; message: string; path: string }
  | { type: "quit-outcome"; outcome: QuitOutcome };

export type StartedServer = Pick<AppHost, "origin"> & {
  agents: AgentsAddress;
  environment: string;
};
/** `message`: it failed otherwise than on a save. */
export type QuitOutcome = { ok: true } | { ok: false; unsaved: Unsaved[]; message?: string };

/** The window's process's end. */
export type AppChannel = {
  /** The server started, or why it could not. */
  start(
    settings: AppHostSettings,
  ): Promise<({ ok: true } & StartedServer) | { ok: false; message: string }>;
  shown(document: string | null): void;
  installedFonts(result: InstalledFonts): void;
  quit(discard: readonly Discarded[]): Promise<QuitOutcome>;
  /** The server's process ended: what is asked of it has no answer to come. */
  ended(message: string): void;
};

/** Talks to the server's process at the other end of `port`, and does what it asks of `native`. */
export function createAppChannel(port: ChannelPort, native: NativeSide): AppChannel {
  type Start = Awaited<ReturnType<AppChannel["start"]>>;
  let starting: ((outcome: Start) => void) | null = null;
  let quitting: ((outcome: QuitOutcome) => void) | null = null;
  let over: string | null = null;
  const post = (message: ToServer) => {
    if (over === null) port.postMessage(message);
  };
  const { renderer } = native;
  const asked: { [K in keyof Asked]: (input: never) => Promise<unknown> } = {
    capture: renderer.capture,
    measure: renderer.measure,
    accessibility: renderer.accessibility,
    print: renderer.print,
    shrink: native.shrink,
    trash: native.trash,
    agentOpened: native.agentOpened,
    settle: native.settle,
  };

  // The other end is this app's own, as the messages say.
  port.onMessage((given) => {
    const message = given as ToApp;
    switch (message.type) {
      case "started":
        return starting?.({ ok: true, ...message.server });
      case "not-started":
        return starting?.({ ok: false, message: message.message });
      case "ask": {
        const { id, what, input } = message;
        void (async () => asked[what](input as never))().then(
          (value) => post({ type: "answer", id, value }),
          (error: unknown) => post({ type: "failure", id, message: errorMessage(error) }),
        );
        return;
      }
      case "resume":
        return native.resume(message.document);
      case "closed":
        return native.closed(message.document, message.message);
      case "report":
        return native.report(message.message, message.path);
      case "quit-outcome":
        return quitting?.(message.outcome);
    }
  });

  return {
    start: (settings) =>
      new Promise((resolve) => {
        starting = resolve;
        if (over !== null) resolve({ ok: false, message: over });
        post({ type: "start", settings });
      }),
    shown: (document) => post({ type: "shown", document }),
    installedFonts: (result) => post({ type: "installed-fonts", result }),
    quit: (discard) =>
      new Promise((resolve) => {
        quitting = resolve;
        // Nothing is left of it to save.
        if (over !== null) resolve({ ok: true });
        post({ type: "quit", discard });
      }),
    ended(message) {
      over = message;
      starting?.({ ok: false, message });
      // Before it said that everything is saved.
      quitting?.({ ok: false, unsaved: [], message });
    },
  };
}
