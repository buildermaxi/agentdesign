import { type Account, projectPath, readAccount, SESSION_PATH } from "@opendesign/core";
import { errorMessage } from "./atomic-write.ts";
import {
  asking,
  createHostClient,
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

/** Those a request has of its own, or that say who asks: the token is the only credential. */
const RESERVED =
  /^(?:authorization|connection|content-.*|cookie|host|origin|sec-.*|te|trailer|transfer-encoding|upgrade)$/;
const NAME = /^[!#$%&'*+.^`|~\w-]+$/;

/**
 * The headers of `text`, one `Name: value` each line, sent with every request for what is in front of
 * the server (a service token of Cloudflare Access), or why they cannot be. Never says a value.
 */
export function readHeaders(
  text: string,
): { ok: true; headers: Record<string, string> } | { ok: false; message: string } {
  const headers: Record<string, string> = {};
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (line.trim() === "" || line.startsWith("#")) continue;
    const at = line.indexOf(":");
    const name = line.slice(0, Math.max(at, 0)).trim().toLowerCase();
    const value = line.slice(at + 1).trim();
    const refuse = (why: string) => ({ ok: false as const, message: `line ${index + 1} ${why}` });
    if (!NAME.test(name) || !/^[\x20-\x7e]+$/.test(value)) {
      return refuse("is not `Name: value`.");
    }
    if (RESERVED.test(name)) return refuse(`has \`${name}\`, which is not one to give.`);
    headers[name] = value;
  }
  return { ok: true, headers };
}

export type RemoteClient = HostClient & {
  /** Whose the token is; `null` when nobody's. Throws when the server does not say. */
  account(): Promise<Account | null>;
};

/** What each request to a server elsewhere says of who asks, as it is then. */
export type RemoteAccess = {
  token(): string | null;
  /** For what is in front of the server. */
  headers(): Readonly<Record<string, string>>;
};

const farAs = ({ token, headers }: RemoteAccess): HostClientOptions => ({
  far: {
    headers() {
      const now = token();
      return now === null ? headers() : { ...headers(), authorization: `Bearer ${now}` };
    },
  },
});

/** Who `access` is on the server at `origin`, and the projects they were given there. */
export async function lookAtServer(
  origin: string,
  access: RemoteAccess,
): Promise<{ ok: true; account: Account } | NotThere> {
  let status: number;
  let body: string;
  try {
    const res = await asking(origin, farAs(access))(SESSION_PATH);
    body = (await read(res, MAX_ACCOUNT_BYTES)).toString("utf8");
    status = res.statusCode ?? 500;
  } catch {
    return { ok: false, reason: "nothing", message: `${origin} does not answer.` };
  }
  const account = status === 200 ? readAccount(parsed(body)) : undefined;
  if (account !== undefined) {
    return (await tooOther(origin, access, account)) ?? { ok: true, account };
  }
  return whyRefused(origin, status, body, "an agentdesign server for other machines");
}
const MAX_ACCOUNT_BYTES = 4 * 1024 * 1024;

/** Why this app cannot use a server that knows the person: each of its projects says its version. */
async function tooOther(
  origin: string,
  access: RemoteAccess,
  { projects }: Account,
): Promise<NotThere | null> {
  const [first] = projects;
  if (first === undefined) return null;
  const there = await createHostClient(
    remoteAddress(origin, first.id).base,
    farAs(access),
  ).identity();
  const why = there.ok ? incompatibility(there.identity) : undefined;
  return why === undefined
    ? null
    : { ok: false, reason: "other", message: `The server cannot be used: ${why}` };
}

/** Asks the server at `address` for a person. */
export function createRemoteClient(
  { origin, base }: RemoteAddress,
  access: RemoteAccess,
): RemoteClient {
  const options = farAs(access);
  const ask = asking(base, options);
  const askSession = asking(origin, options);
  return {
    ...createHostClient(base, options),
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
        const res = await ask("/images", sent, bytes);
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
