import { rmSync } from "node:fs";
import type { TokenStore } from "./remote-link.ts";
import { createSecretStore, type Vault } from "./token-store.ts";

export type Credentials = {
  /** Whether they are kept for the next start: the system has a safe place for them. */
  readonly kept: boolean;
  /** The person's token on the server at `origin`. */
  of(origin: string): TokenStore;
};

/**
 * The token of each server, under its origin, so that none is sent to another: encrypted on the disk
 * where the system can keep it, and in any case in this process until the app ends. A window that goes
 * to another place and comes back asks for nothing again.
 */
export function createCredentials(paths: {
  tokens: string;
  /** Where 0.2.0 kept the service tokens of Cloudflare Access: nothing reads them, and they go. */
  serviceTokens: string;
  vault: Vault;
}): Credentials {
  const { vault } = paths;
  const known = new Map<string, TokenStore>();
  try {
    rmSync(paths.serviceTokens, { force: true });
  } catch (error) {
    // Tried again at the next start.
    console.error("The service tokens of a former version are still on the disk:", error);
  }

  function make(origin: string): TokenStore {
    const tokens = createSecretStore(paths.tokens, origin, vault);
    // Read once needed: the system may ask the person to allow it. `null`: there is none, or no more.
    let token: string | null | undefined;
    return {
      read: () => (token === undefined ? (token = tokens.read()) : token),
      keep(given) {
        token = given;
        tokens.keep(given);
      },
      forget() {
        token = null;
        return tokens.forget();
      },
    };
  }
  return {
    get kept() {
      return vault.safe;
    },
    of(origin) {
      const there = known.get(origin) ?? make(origin);
      known.set(origin, there);
      return there;
    },
  };
}
