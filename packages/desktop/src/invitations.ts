import type { Account, CodeAnswer, CodePart, GivenCode } from "@opendesign/core";
import type { createInvitationClient } from "@opendesign/server";
import type { Credentials } from "./credentials.ts";
import { ACCESS_REFUSED, readAccess } from "./servers.ts";

export type InvitationsOptions = {
  credentials: Credentials;
  client: typeof createInvitationClient;
  /** Whether the server is one of the person's. */
  isListed(origin: string): boolean;
  /** Why no other can be. */
  full(): string | null;
  /** The person is signed in there, everything kept. */
  onEntered(origin: string, account: Account): void;
};

/**
 * What the app does with a one-time code. The code is in memory alone, until it was used or another
 * is given: no message, log or file has it. What it gives is this app's own access, kept as a token.
 */
export type Invitations = {
  /** What it is for, which does not use it. */
  look(given: GivenCode): Promise<CodeAnswer>;
  /** Signs in with it. Nothing is kept of one that is refused. */
  use(given: GivenCode): Promise<CodeAnswer>;
};

const refused = (of: CodePart, message: string): CodeAnswer => ({ is: "refused", of, message });

/** What is wrong with what was typed, before anything is sent. */
function read(given: GivenCode): { headers: Headers | null } | CodeAnswer {
  if (!URL.canParse(given.origin))
    return refused("address", "This is not the address of a server.");
  if (given.clientId === "" && given.clientSecret === "") return { headers: null };
  const headers = readAccess(given.clientId, given.clientSecret);
  return typeof headers === "string" ? refused("access", headers) : { headers };
}

export function createInvitations(options: InvitationsOptions): Invitations {
  const { credentials } = options;
  type Client = ReturnType<typeof createInvitationClient>;
  type Failed = Extract<Awaited<ReturnType<Client["look" | "accept"]>>, { ok: false }>;
  /**
   * The last code given. Its client is kept while it may be of use: sent again by the same one when
   * its answer was lost, it gives the access it gave.
   */
  let last: { origin: string; code: string; held: { headers: Headers }; client: Client } | null =
    null;

  /** `null` headers: what is kept for the server. */
  function clientOf({ origin, code }: GivenCode, headers: Headers | null): Client {
    const sent = headers ?? credentials.of(origin).headers();
    if (last !== null && last.origin === origin && last.code === code) {
      last.held.headers = sent;
      return last.client;
    }
    const held = { headers: sent };
    const client = options.client({ origin, code }, () => held.headers);
    last = { origin, code, held, client };
    return client;
  }

  function whyNot({ reason, message }: Failed, gave: boolean): CodeAnswer {
    switch (reason) {
      case "nothing":
        return refused("address", `${message} Try again with the same code.`);
      case "elsewhere":
        return refused("access", gave ? ACCESS_REFUSED : ACCESS_NEEDED);
      case "other":
        return refused("address", message);
      default:
        return refused("code", message);
    }
  }

  return {
    async look(given) {
      const typed = read(given);
      if ("is" in typed) return typed;
      const found = await clientOf(given, typed.headers).look();
      if (found.ok) return { is: "good", invitation: found.invitation };
      return whyNot(found, typed.headers !== null);
    },
    async use(given) {
      const typed = read(given);
      if ("is" in typed) return typed;
      const { origin, code } = given;
      const listed = options.isListed(origin);
      const full = listed ? null : options.full();
      if (full !== null) return refused("address", full);
      const client = clientOf(given, typed.headers);
      const got = await client.accept();
      if (!got.ok) return whyNot(got, typed.headers !== null);
      if (last?.origin === origin && last.code === code) last = null;
      // Taken out of the list meanwhile, it does not come back.
      if (listed && !options.isListed(origin)) {
        return refused("address", "This server is no longer in the list.");
      }
      const own = credentials.of(origin);
      if (typed.headers !== null) own.keepHeaders(typed.headers);
      own.tokens.keep(got.token);
      options.onEntered(origin, got.account);
      return { is: "in" };
    },
  };
}

type Headers = Readonly<Record<string, string>>;

const ACCESS_NEEDED =
  "Cloudflare Access is in front of this server: give this app a service token it lets in.";
