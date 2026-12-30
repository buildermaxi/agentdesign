import type { Account, CodeAnswer, CodePart, GivenCode } from "@opendesign/core";
import type { createInvitationClient } from "@opendesign/server";
import type { Credentials } from "./credentials.ts";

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
  /**
   * The person signs out of the server at `origin`, or forgets it: a code of it that is being used signs
   * nobody in, whenever the server takes it.
   */
  leave(origin: string): void;
};

const refused = (of: CodePart, message: string): CodeAnswer => ({ is: "refused", of, message });

export function createInvitations(options: InvitationsOptions): Invitations {
  type Client = ReturnType<typeof createInvitationClient>;
  type Failed = Extract<Awaited<ReturnType<Client["look" | "accept"]>>, { ok: false }>;
  /**
   * The last code given. Its client is kept while it may be of use: sent again by the same one when
   * its answer was lost, it gives the access it gave.
   */
  let last: (GivenCode & { client: Client }) | null = null;
  /** How many times each server was left. */
  const leaves = new Map<string, number>();

  /** `undefined`: it is for no address. */
  function clientOf({ origin, code }: GivenCode): Client | undefined {
    if (!URL.canParse(origin)) return undefined;
    if (last?.origin === origin && last.code === code) return last.client;
    const client = options.client({ origin, code });
    last = { origin, code, client };
    return client;
  }

  function whyNot({ reason, message }: Failed): CodeAnswer {
    switch (reason) {
      case "nothing":
        return refused("address", `${message} Try again with the same code.`);
      case "elsewhere":
      case "other":
        return refused("address", message);
      default:
        return refused("code", message);
    }
  }

  return {
    async look(given) {
      const client = clientOf(given);
      if (client === undefined) return NO_SERVER;
      const found = await client.look();
      return found.ok ? { is: "good", invitation: found.invitation } : whyNot(found);
    },
    async use(given) {
      const { origin, code } = given;
      const listed = options.isListed(origin);
      const before = leaves.get(origin);
      const full = listed ? null : options.full();
      if (full !== null) return refused("address", full);
      const client = clientOf(given);
      if (client === undefined) return NO_SERVER;
      const got = await client.accept();
      if (leaves.get(origin) !== before) return LEFT;
      if (!got.ok) return whyNot(got);
      if (last?.origin === origin && last.code === code) last = null;
      // Taken out of the list meanwhile, it does not come back.
      if (listed && !options.isListed(origin)) {
        return refused("address", "This server is no longer in the list.");
      }
      options.credentials.of(origin).keep(got.token);
      options.onEntered(origin, got.account);
      return { is: "in" };
    },
    leave(origin) {
      leaves.set(origin, (leaves.get(origin) ?? 0) + 1);
      // Sent again, it would have the access it gave.
      if (last?.origin === origin) last = null;
    },
  };
}

const LEFT = refused(
  "code",
  "You signed out of this server while the code was being used, so it signed nobody in. It works once: ask " +
    "the owner of the server for another.",
);

const NO_SERVER = refused("address", "This is not the address of a server.");
