import {
  type AccessLost,
  type Account,
  type CodeAnswer,
  type HostList,
  readCodeFor,
  type PlaceAway,
  type Timers,
} from "@opendesign/core";
import {
  createRemoteClient,
  type HostIdentity,
  incompatibility,
  type NotThere,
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
  tokens: TokenStore;
  /** Signs in with a one-time code: what it gives is then in `tokens`. */
  enter(code: string): Promise<CodeAnswer>;
  /**
   * Asks the person to sign in, `null` once the server let in the one whose designs are open: whatever it
   * does meanwhile, or does not answer, is said in the question, which hides them. `why`: what became of
   * the access they had.
   */
  ask(asked: { message: string | null; busy: boolean; why?: AccessLost } | null): void;
  /** Who is signed in, once known. */
  onAccount(signedIn: { account: Account; project: string; writes: boolean }): void;
  /** The server cannot be used, and why, or it can again (`null`). Never while it asks. */
  onAway(away: PlaceAway | null): void;
  onReached(reached: Reached, again: boolean): void;
  onChanged(list: HostList): void;
  /** The server was there until now. */
  onLost?(): void;
  /** `nextTry` or `trying` changed. */
  onTry?(): void;
  /** Tests give shorter ones, or a clock of their own. */
  retryMs?: number;
  timers?: Timers;
  now?: () => number;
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
  /**
   * Looks at the server now, with what is kept for it: the person changed that, or cannot wait. Ends a
   * `pause`.
   */
  tryNow(): void;
  /**
   * Looks at the server no more until `tryNow`, a sign-in or an access found by another way. What is there
   * already goes on, and a look on its way says nothing.
   */
  pause(): void;
  /** When it is looked at again by itself: `null` while it is being, or will not be. */
  readonly nextTry: number | null;
  readonly trying: boolean;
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

const NO_ACCESS =
  "You have no access to this project now, or it is no longer there. The owner of the server can give it back.";

/** What a question says of a server that cannot be used. */
const plain = ({ outage, message }: Omit<PlaceAway, "since">) =>
  outage === true ? "The server does not answer now. It is asked again by itself." : message;

const noop = () => {};

/** What a look at the server found. */
type Found =
  | { is: "there"; identity: HostIdentity; account: Account }
  | { is: "nobody" }
  | ({ is: "refused" } & Omit<NotThere, "ok">);

/** What to say of a server that cannot be used, and which step it is of. */
export function awayOf({
  reason,
  reached,
  message,
}: Omit<NotThere, "ok">): Omit<PlaceAway, "since"> {
  if (reason !== "nothing") return { step: reason === "elsewhere" ? "edge" : "server", message };
  return {
    step: reached === true ? "server" : "network",
    message: `${message} It is asked again.`,
    outage: true,
  };
}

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
  const { address, tokens, retryMs = RETRY_MS, now: clock = () => Date.now() } = options;
  const timers: Timers = options.timers ?? {
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
  let token: string | null = null;
  /** Whose designs are open from here, once one signed in: what their pages hold is theirs. */
  let person: string | null = null;
  let now: Reached | null = null;
  const first = Promise.withResolvers<Reached | null>();
  let reachedOnce = false;
  let ending = false;
  let asking = false;
  /**
   * What became of the access of the person whose designs are open, until they are let in again: whatever
   * the server does next is said in the question, never as an outage, which would show the designs.
   */
  let lost: AccessLost | undefined;
  /** Why the last sign-in typed failed: it stays said until there is another, whatever a look finds. */
  let refusal: string | null = null;
  /** The question as it was last asked: the same is not asked again over what is being typed. */
  let asked: string | null = null;
  let stopListening = noop;
  let retry: unknown = null;
  let nextTry: number | null = null;
  let trying = false;
  let paused = false;
  /** Counts the looks, for one that a pause ended to say nothing. */
  let looks = 0;
  let failures = 0;
  /** How many tokens typed are being looked at: the last one says what comes next. */
  let signing = 0;
  /** The codes sent: what a look from before one finds is not about it. */
  let codes = 0;
  /** What was said since the server was last there. */
  let said: PlaceAway | null = null;

  const origin = typeof address === "string" ? "" : address.origin;
  const connect = (): RemoteClient | null =>
    typeof address === "string" ? null : createRemoteClient(address, () => token);
  let client = connect();

  function say(away: Omit<PlaceAway, "since">): void {
    if (asking || lost !== undefined) return ask(plain(away));
    if (said?.message === away.message && said.step === away.step) return;
    // Another reason on the way back is still the same absence.
    said = { ...away, since: said?.since ?? new Date(clock()).toISOString() };
    options.onAway(said);
  }
  const sayUnusable = (message: string) => say({ step: "server", message });
  function sayNothing(): void {
    if (said === null) return;
    said = null;
    options.onAway(null);
  }

  function ask(message: string | null, busy = false): void {
    // One word about it at a time.
    sayNothing();
    asking = true;
    const question = { message, busy, ...(lost === undefined ? {} : { why: lost }) };
    const text = JSON.stringify(question);
    if (text === asked) return;
    asked = text;
    options.ask(question);
  }

  function up(server: RemoteClient, { identity, account }: Extract<Found, { is: "there" }>): void {
    person = account.id;
    failures = 0;
    stopTrying();
    paused = false;
    lost = undefined;
    sayNothing();
    if (asking) options.ask(null);
    asking = false;
    asked = refusal = null;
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
      options.onLost?.();
      again(0);
    });
    const before = reachedOnce;
    reachedOnce = true;
    first.resolve(reached);
    options.onReached(reached, before);
  }

  function stopTrying(): void {
    timers.clearTimeout(retry);
    retry = nextTry = null;
    trying = false;
  }

  function again(ms: number): void {
    stopTrying();
    if (paused) return options.onTry?.();
    nextTry = clock() + ms;
    retry = timers.setTimeout(() => {
      retry = nextTry = null;
      void lookAgain();
    }, ms);
    // One that comes at once is told of as it begins.
    if (ms > 0) options.onTry?.();
  }

  async function lookAgain(): Promise<void> {
    const server = client;
    if (server === null) return;
    const used = token;
    const before = codes;
    const own = ++looks;
    trying = true;
    options.onTry?.();
    const found = await look(server);
    if (own !== looks) return;
    trying = false;
    // Another token or a code was typed meanwhile, the machine slept, or the window goes.
    if (ending || server !== client || used !== token || before !== codes || now !== null) return;
    if (found.is === "there") {
      if (isAnother(found)) ask(notTheirs(found));
      else {
        const why = whyNot(found);
        if (why === null) return up(server, found);
        sayUnusable(why);
      }
    } else if (found.is === "nobody") {
      if (used !== null) lost = "ended";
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
      lost = "removed";
      ask(refusal);
    } else say(awayOf(found));
    again(Math.min(retryMs * 2 ** failures, MAX_RETRY_MS));
    failures = Math.min(failures + 1, 10);
  }

  /** Signs in with a code, then goes on as at a start: it is used, whatever the server says next. */
  async function enter(typed: string): Promise<void> {
    const read = readCodeFor(origin, typed);
    if (!read.ok) return ask((refusal = read.message));
    codes++;
    stopTrying();
    ask(null, true);
    const answer = await options.enter(read.value);
    // Signed in from Settings meanwhile, or the window goes.
    if (now !== null || ending) return;
    if (answer.is === "in") {
      // Asked until the look that says whose it is: it may be another person's.
      token = tokens.read();
      failures = 0;
      return again(0);
    }
    if (answer.is === "refused") ask((refusal = answer.message));
    if (token !== null) again(retryMs);
  }

  type There = Extract<Found, { is: "there" }>;
  /** The designs open are not those of who the server lets in: a question hides them. */
  const isAnother = ({ account }: There) => person !== null && account.id !== person;
  const notTheirs = ({ account }: There) =>
    `The designs open here are another person's: close them, and open this project again to be ` +
    `${account.name}.`;

  function whyNot({ identity }: There): string | null {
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
        return sayUnusable(address as string);
      }
      token = tokens.read();
      if (token === null) return ask(null);
      await lookAgain();
    },
    async signIn(typed) {
      const server = client;
      if (server === null || now !== null || ending) return;
      refusal = null;
      if (!TOKEN.test(typed)) return enter(typed);
      stopTrying();
      const former = token;
      ask(null, true);
      token = typed;
      signing++;
      const found = await look(server);
      signing--;
      if (ending || token !== typed) return;
      const refuse = (message: string) => {
        token = former;
        ask((refusal = message));
        if (former !== null) again(retryMs);
      };
      if (found.is === "nobody") {
        return refuse(
          "This token is not valid: it was not copied whole, or it ended. The owner of the server " +
            "can give you another.",
        );
      }
      if (found.is === "refused") {
        return refuse(found.reason === "no-access" ? NO_ACCESS : plain(awayOf(found)));
      }
      const why = isAnother(found) ? notTheirs(found) : whyNot(found);
      if (why !== null) return refuse(why);
      tokens.keep(typed);
      up(server, found);
    },
    tryNow() {
      // One that still lives is waited for again too, once it goes.
      paused = false;
      if (client === null || now !== null || ending) return;
      token = tokens.read() ?? token;
      failures = 0;
      if (token !== null) again(0);
    },
    pause() {
      paused = true;
      looks++;
      stopTrying();
    },
    get nextTry() {
      return nextTry;
    },
    get trying() {
      return trying;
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
      stopTrying();
      stopListening();
      first.resolve(null);
      return { ok: true };
    },
    drop: () => void (now = null),
  };
}
