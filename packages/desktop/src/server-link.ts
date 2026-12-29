import type { HostList, InstalledFonts } from "@opendesign/core";
import {
  type AgentsAddress,
  type AppChannel,
  type AppHostSettings,
  type ChannelPort,
  createAppChannel,
  createHostClient,
  type Discarded,
  type HostClient,
  type HostIdentity,
  incompatibility,
  type NativeSide,
  type QuitOutcome,
} from "@opendesign/server";

/**
 * The server this window's documents are on (#268), and the only way to them: the window is a
 * client of it, whether it started it or joined one that was there. One it started ends with it, and
 * is started again when it stops by itself. One it joined is nobody's here: it is only left.
 */
export type Reached = {
  client: HostClient;
  owned: boolean;
  agents: AgentsAddress;
  /** Another at each start of a server: what was known of the former one is not true of it. */
  environment: string;
  /** The folder or the project it serves, by its name; `null`: the whole of this machine. */
  serves: string | null;
};

export type ServerLink = {
  /** `null` while there is none: it starts, or it went. */
  readonly now: Reached | null;
  /** The window joined one that was there: it is there or waited for, and never one of its own. */
  readonly joined: boolean;
  /** It is on another machine (`remote-link.ts`): no path of this one means anything to it. */
  readonly remote: boolean;
  /** The server once there is one, or `null` when there will be none. */
  reach(): Promise<Reached | null>;
  /** Joins or starts it. */
  start(): Promise<void>;
  /** What the window shows, for the tools of the agents: a server that was only joined is not told. */
  shown(document: string | null): void;
  installedFonts(result: InstalledFonts): void;
  /**
   * Ends a server of this window, its last writes done, and leaves one it joined as it is. When it
   * fails, it goes on.
   */
  quit(discard: readonly Discarded[]): Promise<QuitOutcome>;
  /** The window left for good, whatever `quit` said: nothing of it runs on, or is waited for. */
  drop(): void;
};

/** The server's process. */
export type ServerProcess = {
  port: ChannelPort;
  onExit(listener: () => void): void;
  kill(): void;
};

export type ServerLinkOptions = {
  settings: AppHostSettings;
  native: NativeSide;
  /** Starts the process of a server of this window's own. */
  spawn(): ServerProcess;
  /** The address of the server to join, for a window asked to at its start. */
  join: string | null;
  /** The server that answers where agents look for this window's own is nobody's: join it? */
  askToJoin(identity: HostIdentity, origin: string): Promise<boolean>;
  /** There is one. `again`: there was one before it, whose documents it may not have open. */
  onReached(reached: Reached, again: boolean): void;
  /** Something the person must know: a server that went, or could not be joined. */
  report(message: string): void;
  /** What was reported is no longer true: the server is back. */
  withdraw(message: string): void;
  /** There is none, for good: `message` says why. */
  onFailed(message: string): void;
  /** One of its lists changed. */
  onChanged(list: HostList): void;
  /** Tests give shorter ones. */
  retryMs?: number;
  quitTimeoutMs?: number;
};

/** Between two looks at a server that was joined and went. */
const RETRY_MS = 1000;
/** The most times a server is started again in `RESTARTS_WITHIN_MS`. */
const MAX_RESTARTS = 3;
const RESTARTS_WITHIN_MS = 60_000;
/** How long a server may take to write what is left and end: past it, the person decides. */
const QUIT_TIMEOUT_MS = 30_000;

const noop = () => {};

/** Why the server that says it is `identity` is not joined. `folder`: the only one it may serve. */
function whyNot(identity: HostIdentity, folder: string | null): string | null {
  const why = incompatibility(identity);
  if (why !== undefined) return why;
  if (identity.kind !== "folder") {
    return "it is the one of another agentdesign window, and ends with it.";
  }
  if (folder !== null && identity.folder !== folder) {
    return `it serves another folder, ${identity.folder}, not ${folder}.`;
  }
  return null;
}
/** A server that nobody of this app started. */
const joined = (client: HostClient, { environment, folder }: HostIdentity): Reached => ({
  client,
  owned: false,
  agents: { on: true, url: `${client.address}/mcp` },
  environment,
  serves: folder,
});

export function createServerLink(options: ServerLinkOptions): ServerLink {
  const { settings, native, retryMs = RETRY_MS, quitTimeoutMs = QUIT_TIMEOUT_MS } = options;
  let now: Reached | null = null;
  let next = Promise.withResolvers<Reached | null>();
  let reachedOnce = false;
  let channel: AppChannel | null = null;
  let kill = noop;
  /** The window goes: a server that ends now is not missed. */
  let ending = false;
  let stopListening = noop;
  let restarts: number[] = [];
  let fonts: InstalledFonts | null = null;
  let shown: string | null = null;
  let retry: ReturnType<typeof setTimeout> | undefined;
  /** The folder of the server that was joined: the person agreed to that one. */
  let folder: string | null = null;

  /** What was said since the server that was joined went. */
  const waiting: string[] = [];
  function sayWaiting(message: string): void {
    waiting.push(message);
    options.report(message);
  }

  function upJoined(client: HostClient, identity: HostIdentity): void {
    folder = identity.folder;
    for (const message of waiting.splice(0)) options.withdraw(message);
    up(joined(client, identity));
  }

  function up(reached: Reached): void {
    now = reached;
    listen(reached);
    const again = reachedOnce;
    reachedOnce = true;
    next.resolve(reached);
    options.onReached(reached, again);
  }

  function gone(): void {
    now = null;
    next = Promise.withResolvers();
    stopListening();
  }

  function fail(message: string): void {
    next.resolve(null);
    options.onFailed(message);
  }

  function listen(reached: Reached): void {
    stopListening = reached.client.listen(options.onChanged, () => {
      if (now !== reached || ending) return;
      if (!reached.owned) {
        gone();
        sayWaiting(`The server at ${reached.client.address} stopped: waiting for it.`);
        lookAgain(reached.client, null);
        return;
      }
      // Its process says when it ends: until then, only what it tells is asked again.
      retry = setTimeout(() => {
        if (now === reached && !ending) listen(reached);
      }, retryMs);
    });
  }

  // --- One that was there -------------------------------------------------------------------------

  /** Joins the server of `client`, of `asked` alone when it is given, or gives why not. */
  async function join(client: HostClient, asked: string | null): Promise<string | null> {
    const there = await client.identity();
    if (!there.ok) return there.message;
    const why = whyNot(there.identity, asked);
    if (why !== null) return `The server at ${client.address} cannot be used: ${why}`;
    if (!ending) upJoined(client, there.identity);
    return null;
  }

  /** Waits for a server that was joined to be back. `told`: why what is there is not it. */
  function lookAgain(client: HostClient, told: string | null): void {
    retry = setTimeout(async () => {
      if (ending) return;
      const there = await client.identity();
      let why: string | null = null;
      if (!there.ok) why = there.reason === "nothing" ? null : there.message;
      else {
        why = whyNot(there.identity, folder);
        if (why === null && !ending) return upJoined(client, there.identity);
      }
      if (why !== null && why !== told) {
        sayWaiting(`What answers at ${client.address} now is not used: ${why}`);
      }
      if (!ending) lookAgain(client, why ?? told);
    }, retryMs);
  }

  // --- One of this window's own -------------------------------------------------------------------

  /** `off`: why agents do not reach it, when that is known before it starts. */
  async function startOwn(off: string | null = null): Promise<void> {
    // The window left while the person was asked, or another server was.
    if (ending) return;
    const child = options.spawn();
    const own = createAppChannel(child.port, native);
    channel = own;
    kill = () => child.kill();
    let started = false;
    child.onExit(() => {
      own.ended("The process of its server ended.");
      if (channel !== own) return;
      channel = null;
      kill = noop;
      if (ending || !started) return;
      gone();
      restart(off);
    });
    const outcome = await own.start(settings);
    if (ending) return;
    if (!outcome.ok) {
      if (channel === own) channel = null;
      child.kill();
      return fail(`agentdesign could not start its server: ${outcome.message}`);
    }
    started = true;
    if (fonts !== null) own.installedFonts(fonts);
    own.shown(shown);
    const { origin, agents, environment } = outcome;
    up({
      client: createHostClient(origin),
      owned: true,
      agents: agents.on || off === null ? agents : { ...agents, message: off },
      environment,
      serves: null,
    });
  }

  function restart(off: string | null): void {
    const recent = restarts.filter((at) => Date.now() - at < RESTARTS_WITHIN_MS);
    if (recent.length >= MAX_RESTARTS) {
      return fail(
        "agentdesign's server keeps stopping: restart agentdesign. What is on disk is there.",
      );
    }
    restarts = [...recent, Date.now()];
    options.report(
      "agentdesign's server stopped by itself and was started again: what was done before cannot be " +
        "undone.",
    );
    void startOwn(off);
  }

  return {
    get now() {
      return now;
    },
    get joined() {
      return folder !== null;
    },
    remote: false,
    reach: () => next.promise,
    async start() {
      if (options.join !== null) {
        const origin = localOrigin(options.join);
        const why =
          origin === null
            ? `${options.join} is not the address of a server of this machine, as http://127.0.0.1:7431.`
            : await join(createHostClient(origin), null);
        if (why === null) return;
        options.report(`${why} This window has a server of its own.`);
        return startOwn();
      }
      const { port } = settings;
      if (port === 0) return startOwn();
      const client = createHostClient(`http://127.0.0.1:${port}`);
      const there = await client.identity();
      // The one of another window ends with it: nothing to join.
      if (!there.ok || there.identity.kind !== "folder") return startOwn();
      const why = incompatibility(there.identity);
      if (why !== undefined) {
        return startOwn(
          `The MCP server is off: the agentdesign server at ${client.address} cannot be joined, as ${why}`,
        );
      }
      if (!(await options.askToJoin(there.identity, client.address))) return startOwn();
      const since = await join(client, there.identity.folder);
      if (since !== null) return startOwn(`The MCP server is off: ${since}`);
    },
    shown(document) {
      shown = document;
      channel?.shown(document);
    },
    installedFonts(result) {
      fonts = result;
      channel?.installedFonts(result);
    },
    async quit(discard) {
      ending = true;
      clearTimeout(retry);
      if (channel === null) {
        stopListening();
        next.resolve(null);
        return { ok: true };
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<QuitOutcome>((resolve) => {
        const message = "it does not answer.";
        timer = setTimeout(() => resolve({ ok: false, unsaved: [], message }), quitTimeoutMs);
      });
      const outcome = await Promise.race([channel.quit(discard), late]);
      clearTimeout(timer);
      if (outcome.ok) {
        // It ends by itself, its work done.
        kill = noop;
        stopListening();
        next.resolve(null);
        return outcome;
      }
      ending = false;
      // It ended without its work done: the window goes on with another.
      if (now?.owned === true && channel === null) {
        gone();
        restart(null);
      }
      return outcome;
    },
    drop() {
      ending = true;
      clearTimeout(retry);
      stopListening();
      kill();
      now = null;
      next.resolve(null);
      next = Promise.withResolvers();
      next.resolve(null);
    },
  };
}

/**
 * Whether `address` asks for a server of this machine: it is then replaced by one of the window's own
 * when it cannot be joined. One that asks for a server elsewhere never is, however it is written.
 */
export const isLocalAddress = (address: string): boolean =>
  localOrigin(address) !== null
    ? !new URL(address).pathname.startsWith("/projects/")
    : !/^https?:|\/projects\/|^(?!127\.)[^/]*\./i.test(address);

/** The origin of a server of this machine, or `null`: a window joins no other (#268). */
export function localOrigin(address: string): string | null {
  const url = URL.canParse(address) ? new URL(address) : null;
  const isLocal = url?.hostname === "127.0.0.1" || url?.hostname === "localhost";
  return url?.protocol === "http:" && isLocal ? url.origin : null;
}
