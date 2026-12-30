import {
  type Account,
  HOST_PATH,
  projectPath,
  readAccount,
  readRefusal,
  IMAGES_PATH,
  SESSION_PATH,
} from "@opendesign/core";
import { errorMessage } from "./atomic-write.ts";
import {
  type Ask,
  asking,
  createHostClient,
  FAR_TIMEOUT_MS,
  type HostClient,
  type HostClientOptions,
  type NotThere,
  parsed,
  read,
  whyRefused,
} from "./host-client.ts";
import { type AddedImage, incompatibility } from "./host-protocol.ts";

/** One project of a server elsewhere (`serve-remote.ts`). */
export type RemoteAddress = {
  /** `https://design.example.com`. */
  origin: string;
  /** Its host, as a person knows it. */
  place: string;
  /** The project's ID. */
  project: string;
  /** What its addresses begin with: `https://design.example.com/projects/<id>`. */
  base: string;
};

/**
 * The project a person names by its address in a browser, or why it is none. In clear, only one of
 * this machine: the token would go to whoever listens.
 */
export function readRemoteAddress(link: string): RemoteAddress | string {
  // The code of an invitation may be there: no message says it.
  const given = link.replace(/#.*$/s, "");
  const url = URL.canParse(given) ? new URL(given) : null;
  const id = url && /^\/projects\/([0-9a-f]+)\/?$/.exec(url.pathname)?.[1];
  if (url === null || !id || url.username !== "" || url.password !== "") {
    return (
      `${given} is not the address of a project: open the server in a browser, pick the project, ` +
      "and give the address shown then, as https://design.example.com/projects/0123456789abcdef."
    );
  }
  const here = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && here)) {
    return `${given} is not an https address: your token would be sent in clear.`;
  }
  return remoteAddress(url.origin, id);
}

/** The project `id` of the server at `origin`, as they were kept. */
export const remoteAddress = (origin: string, id: string): RemoteAddress => ({
  origin,
  place: new URL(origin).host,
  project: id,
  base: origin + projectPath(id),
});

export type RemoteClient = HostClient & {
  /** Whose the token is; `null` when nobody's. Throws when the server does not say. */
  account(): Promise<Account | null>;
};

/** The person's token, as it is then: all that is sent to say who asks. */
export type Token = () => string | null;

const farAs = (token: Token): HostClientOptions => ({
  far: {
    headers(): Record<string, string> {
      const now = token();
      return now === null ? {} : { authorization: `Bearer ${now}` };
    },
  },
});

const WANTED = "an agentdesign server for other machines";

/**
 * Why what answers at `origin` is not to be given a credential, or `null`: it is asked without one, and
 * only the server itself refuses that in its own words. Another sign-in page in front of it is told so
 * before it has a token or a code, and no redirect is followed. `target`: where the credential goes next,
 * asked at once, as that page may be in front of some addresses alone.
 */
export async function whyNotServer(
  origin: string,
  ask: Ask,
  target?: string,
): Promise<NotThere | null> {
  const [session, there] = await Promise.all([
    whyNotAt(origin, ask, SESSION_PATH),
    target === undefined ? null : whyNotAt(origin, ask, target),
  ]);
  return session ?? there;
}

async function whyNotAt(origin: string, ask: Ask, path: string): Promise<NotThere | null> {
  let status: number;
  let body: string;
  try {
    const signal = AbortSignal.timeout(FAR_TIMEOUT_MS);
    const res = await ask(path, { anonymous: true, signal });
    body = (await read(res, MAX_ACCOUNT_BYTES)).toString("utf8");
    status = res.statusCode ?? 500;
  } catch {
    return { ok: false, reason: "nothing", message: `${origin} does not answer.` };
  }
  // A server says of its own address of the session that nobody is signed in. Another may take no `GET`.
  const refuses = path === SESSION_PATH ? status === 401 : status >= 400;
  if (refuses && readRefusal(body) !== undefined) return null;
  return whyRefused(origin, status, body, WANTED);
}

/** Whose `token` is on the server at `origin`, and the projects they were given there. */
export async function lookAtServer(
  origin: string,
  token: Token,
): Promise<{ ok: true; account: Account } | NotThere> {
  const ask = asking(origin, farAs(token));
  const not = await whyNotServer(origin, ask);
  if (not !== null) return not;
  let status: number;
  let body: string;
  try {
    const res = await ask(SESSION_PATH);
    body = (await read(res, MAX_ACCOUNT_BYTES)).toString("utf8");
    status = res.statusCode ?? 500;
  } catch {
    return { ok: false, reason: "nothing", message: `${origin} does not answer.` };
  }
  const account = status === 200 ? readAccount(parsed(body)) : undefined;
  if (account !== undefined) {
    return (await tooOther(origin, token, account)) ?? { ok: true, account };
  }
  return whyRefused(origin, status, body, WANTED);
}
const MAX_ACCOUNT_BYTES = 4 * 1024 * 1024;

/** Why this app cannot use a server that knows the person: each of its projects says its version. */
async function tooOther(
  origin: string,
  token: Token,
  { projects }: Account,
): Promise<NotThere | null> {
  const [first] = projects;
  if (first === undefined) return null;
  const there = await createRemoteClient(remoteAddress(origin, first.id), token).identity();
  if (!there.ok && there.reason === "elsewhere") return there;
  const why = there.ok ? incompatibility(there.identity) : undefined;
  return why === undefined
    ? null
    : { ok: false, reason: "other", message: `The server cannot be used: ${why}` };
}

/** Asks the server at `address` for a person. */
export function createRemoteClient({ origin, base }: RemoteAddress, token: Token): RemoteClient {
  const options = farAs(token);
  const ask = asking(base, options);
  const askSession = asking(origin, options);
  const host = createHostClient(base, options);
  return {
    ...host,
    // What every look begins with: nothing is sent to what is not the server.
    identity: async (timeoutMs) =>
      (await whyNotServer(origin, askSession, base.slice(origin.length) + HOST_PATH)) ??
      host.identity(timeoutMs),
    async account() {
      const res = await askSession(SESSION_PATH);
      const body = parsed((await read(res)).toString("utf8"));
      if (res.statusCode === 401 && body !== undefined) return null;
      const account = res.statusCode === 200 ? readAccount(body) : undefined;
      if (account === undefined) throw new Error(`${origin} did not say who is signed in.`);
      return account;
    },
    // Where an agent sends one too.
    async addImage(bytes): Promise<AddedImage> {
      const type = { "content-type": "application/octet-stream" };
      const sent = { method: "POST", headers: { ...type, "content-length": bytes.byteLength } };
      try {
        const res = await ask(IMAGES_PATH, sent, bytes);
        const answer = parsed((await read(res)).toString("utf8")) as
          | { src?: unknown; width?: unknown; height?: unknown; error?: { message?: unknown } }
          | undefined;
        const { src, width, height } = answer ?? {};
        if (
          res.statusCode === 201 &&
          typeof src === "string" &&
          typeof width === "number" &&
          typeof height === "number"
        ) {
          return { ok: true, src, width, height };
        }
        const said = answer?.error?.message;
        const message = typeof said === "string" ? said : `HTTP ${res.statusCode}.`;
        return { ok: false, message };
      } catch (error) {
        return { ok: false, message: `The image was not sent: ${errorMessage(error)}` };
      }
    },
  };
}
