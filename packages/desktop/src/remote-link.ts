import {
  type Account,
  type AwayStep,
  type CodeAnswer,
  type HostList,
  readCodeFor,
  type PlaceAway,
} from "@opendesign/core";
import {
  createRemoteClient,
  type HostIdentity,
  incompatibility,
  type NotThere,
  type RemoteAccess,
  type RemoteAddress,
  type RemoteClient,
} from "@opendesign/server";
import type { Reached, ServerLink } from "./server-link.ts";

/**
 * One project of a server elsewhere that a window has designs of. It is this one or none: a
 * server that does not answer, or no longer lets the person in, is waited for, and nothing asked
 * meanwhile goes anywhere else, least of all to a server of this machine.
 */
export type RemoteLinkOptions = {
  /** Why it cannot be one, when it cannot. */
  address: RemoteAddress | string;
  /** Sent with each request, for what is in front of the server. */
  headers: RemoteAccess["headers"];
  tokens: TokenStore;
  /** Signs in with a one-time code: what it gives is then in `tokens`. */
  enter(code: string): Promise<CodeAnswer>;
  /** Asks the person to sign in, `null` once it is no longer asked. */
  ask(asked: { message: string | null; busy: boolean } | null): void;
  /** Who is signed in, once known. */
  onAccount(signedIn: { account: Account; project: string; writes: boolean }): void;
  /** The server cannot be used, and why, or it can again (`null`). */
  onAway(away: PlaceAway | null): void;
  onReached(reached: Reached, again: boolean): void;
  onChanged(list: HostList): void;
  /** Tests give shorter ones. */
  retryMs?: number;
};

/** Keeps the token of the person, for the next start. */
export type TokenStore = {
  read(): string | null;
  keep(token: string): void;
  /** False when it is still on the disk. */
  forget(): boolean;
};

export type RemoteLink = ServerLink & {
  /** The person typed a code, the link it is in, or a token. */
  signIn(typed: string): Promise<void>;
  /** Looks at the server now, with what is kept for it: the person changed that, or cannot wait. */
  tryNow(): void;
  /**
   * The machine slept: no connection made before can be trusted, though none says that it is dead.
   * The server is looked at again on new ones, from the first step.
   */
  wake(): void;
};

/** A credential, and no code: what a server from before the codes gives. */
const TOKEN = /^od_/;

/** Between two looks at a server that does not answer: longer each time, up to the most. */
const RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

const noop = () => {};

/** What a look at the server found. */
type Found =
  | { is: "there"; identity: HostIdentity; account: Account }
  | { is: "nobody" }
  | ({ is: "refused" } & Omit<NotThere, "ok">);

async function look(server: RemoteClient): Promise<Found> {
  const there = await server.identity();
  if (!there.ok) {
    const { ok: _, ...why } = there;
    return why.reason === "signed-out" ? { is: "nobody" } : { is: "refused", ...why };
  }
  try {
    const account = await server.account();
    if (account !== null) return { is: "there", identity: there.identity, account };
    return { is: "nobody" };
  } catch {
    // It said which server it is just before.
    const message = `${server.address} does not say who is signed in.`;
    return { is: "refused", reason: "nothing", reached: true, message };
  }
}

export function createRemoteLink(options: RemoteLinkOptions): RemoteLink {
  const { address, headers, tokens, retryMs = RETRY_MS } = options;
  let token: string | null = null;
  /** Whose designs are open from here, once one signed in: what their pages hold is theirs. */
  let person: string | null = null;
  let now: Reached | null = null;
  const first = Promise.withResolvers<Reached | null>();
  let reachedOnce = false;
  let ending = false;
  let asking = false;
  let stopListening = noop;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;
  /** How many tokens typed are being looked at: the last one says what comes next. */
  let signing = 0;
  /** The codes sent: what a look from before one finds is not about it. */
  let codes = 0;
  /** What was said since the server was last there. */
  let said: PlaceAway | null = null;

  const origin = typeof address === "string" ? "" : address.origin;
  const connect = (): RemoteClient | null =>
    typeof address === "string"
      ? null
      : createRemoteClient(address, { token: () => token, headers });
  let client = connect();

  function say(step: AwayStep, message: string): void {
    if (said?.message === message && said.step === step) return;
    // Another reason on the way back is still the same absence.
    said = { step, since: said?.since ?? new Date().toISOString(), message };
    options.onAway(said);
  }
  function sayNothing(): void {
    if (said === null) return;
    said = null;
    options.onAway(null);
  }

  function ask(message: string | null, busy = false): void {
    // One word about it at a time.
    sayNothing();
    asking = true;
    options.ask({ message, busy });
  }

  function up(server: RemoteClient, { identity, account }: Extract<Found, { is: "there" }>): void {
    person = account.id;
    failures = 0;
    sayNothing();
    if (asking) options.ask(null);
    asking = false;
    const own = typeof address === "string" ? null : address.project;
    const writes = account.projects.find(({ id }) => id === own)?.writes === true;
    options.onAccount({ account, project: identity.folder, writes });
    const reached: Reached = {
      client: server,
      owned: false,
      agents: { on: true, url: `${server.address}/mcp` },
      environment: identity.environment,
      serves: identity.folder,
    };
    now = reached;
    stopListening = server.listen(options.onChanged, () => {
      if (now !== reached || ending) return;
      // Its views make their own links again: only the rest waits for this one.
      now = null;
      again(0);
    });
    const before = reachedOnce;
    reachedOnce = true;
    first.resolve(reached);
    options.onReached(reached, before);
  }

  function again(ms: number): void {
    clearTimeout(retry);
    retry = setTimeout(() => void lookAgain(), ms);
  }

  async function lookAgain(): Promise<void> {
    const server = client;
    if (server === null) return;
    const used = token;
    const before = codes;
    const found = await look(server);
    // Another token or a code was typed meanwhile, the machine slept, or the window goes.
    if (ending || server !== client || used !== token || before !== codes || now !== null) return;
    if (found.is === "there") {
      const why = whyNot(found);
      if (why === null) return up(server, found);
      say("server", why);
    } else if (found.is === "nobody") {
      // Another access was given in Settings while the window went on with the one that ends.
      const given = tokens.read();
      if (given !== null && given !== used) {
        token = given;
        return again(0);
      }
      tokens.forget();
      token = null;
      return ask(used === null ? null : "Your access ended: sign in again to go on.");
    } else if (found.reason === "no-access") {
      // It may be given back: it is looked at again, and another token may be typed.
      ask(`${found.message} The owner of the server gives the access.`);
    } else {
      const { reason, reached, message } = found;
      if (reason === "nothing") {
        say(reached === true ? "server" : "network", `${message} It is asked again.`);
      } else if (reason === "elsewhere") say("edge", `${message} ${BEHIND}`);
      else say("server", message);
    }
    again(Math.min(retryMs * 2 ** failures, MAX_RETRY_MS));
    failures = Math.min(failures + 1, 10);
  }

  /** Signs in with a code, then goes on as at a start: it is used, whatever the server says next. */
  async function enter(typed: string): Promise<void> {
    const read = readCodeFor(origin, typed);
    if (!read.ok) return ask(read.message);
    codes++;
    clearTimeout(retry);
    ask(null, true);
    const answer = await options.enter(read.value);
    // Signed in from Settings meanwhile, or the window goes.
    if (now !== null || ending) return;
    if (answer.is === "in") {
      asking = false;
      options.ask(null);
      token = tokens.read();
      failures = 0;
      return again(0);
    }
    if (answer.is === "refused") {
      ask(answer.of === "access" ? `${answer.message} ${BEHIND}` : answer.message);
    }
    if (token !== null) again(retryMs);
  }

  function whyNot({ identity, account }: Extract<Found, { is: "there" }>): string | null {
    if (person !== null && account.id !== person) {
      return (
        `The designs open here are another person's: close them, and open this project again to be ` +
        `${account.name}.`
      );
    }
    const why = incompatibility(identity);
    if (why !== undefined) return `The server cannot be used: ${why}`;
    return identity.kind === "project" ? null : "The server is not one for other machines.";
  }

  return {
    get now() {
      return now;
    },
    joined: true,
    remote: true,
    // Once it was there, nothing waits for it: what is asked while it is away is refused, not made
    // later without a word.
    reach: () => (reachedOnce ? Promise.resolve(now) : first.promise),
    async start() {
      if (client === null) {
        first.resolve(null);
        return say("server", address as string);
      }
      token = tokens.read();
      if (token === null) return ask(null);
      await lookAgain();
    },
    async signIn(typed) {
      const server = client;
      if (server === null || now !== null || ending) return;
      if (!TOKEN.test(typed)) return enter(typed);
      clearTimeout(retry);
      const former = token;
      ask(null, true);
      token = typed;
      signing++;
      const found = await look(server);
      signing--;
      if (ending || token !== typed) return;
      const refuse = (message: string) => {
        token = former;
        ask(message);
        if (former !== null) again(retryMs);
      };
      if (found.is === "nobody") {
        return refuse(
          "This token is not valid: it was not copied whole, or it ended. The owner of the server " +
            "can give you another.",
        );
      }
      if (found.is === "refused") {
        return refuse(found.reason === "elsewhere" ? `${found.message} ${BEHIND}` : found.message);
      }
      const why = whyNot(found);
      if (why !== null) return refuse(why);
      tokens.keep(typed);
      up(server, found);
    },
    tryNow() {
      if (client === null || now !== null || ending) return;
      token = tokens.read() ?? token;
      failures = 0;
      if (token !== null) again(0);
    },
    wake() {
      client = connect();
      if (client === null || ending) return;
      // Someone has to sign in first, or is at it.
      if (token === null || signing > 0) return;
      stopListening();
      now = null;
      failures = 0;
      again(0);
    },
    shown: () => undefined,
    installedFonts: () => undefined,
    async quit() {
      ending = true;
      clearTimeout(retry);
      stopListening();
      first.resolve(null);
      return { ok: true };
    },
    drop: () => void (now = null),
  };
}

/** What to do about what is in front of the server. */
const BEHIND = "Behind Cloudflare Access, give this app a service token: Settings, Servers.";
