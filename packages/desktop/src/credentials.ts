import { readHeaders, type RemoteAccess } from "@opendesign/server";
import type { TokenStore } from "./remote-link.ts";
import { createSecretStore, type Vault } from "./token-store.ts";

/** What the app shows a server elsewhere, and what is in front of it. */
export type ServerCredentials = RemoteAccess & {
  tokens: TokenStore;
  /** There is something for what is in front of it. */
  readonly passes: boolean;
  /** Those given until the app ends, in place of the ones kept. */
  lendHeaders(headers: Readonly<Record<string, string>>): void;
  /** `null` forgets them. False when they are still on the disk. */
  keepHeaders(headers: Readonly<Record<string, string>> | null): boolean;
  /** False when something is still on the disk: this process no longer uses it. */
  forget(): boolean;
};

export type Credentials = {
  /** Whether they are kept for the next start: the system has a safe place for them. */
  readonly kept: boolean;
  of(origin: string): ServerCredentials;
};

/**
 * The secrets of each server, under its origin, so that none is sent to another: encrypted on the
 * disk where the system can keep them, and in any case in this process until the app ends. A window
 * that goes to another place and comes back asks for nothing again.
 */
export function createCredentials(paths: {
  tokens: string;
  headers: string;
  vault: Vault;
}): Credentials {
  const { vault } = paths;
  const known = new Map<string, ServerCredentials>();

  function make(origin: string): ServerCredentials {
    const tokens = createSecretStore(paths.tokens, origin, vault);
    const passes = createSecretStore(paths.headers, origin, vault);
    // Read once needed: the system may ask the person to allow it. `null`: there is none, or no more.
    let token: string | null | undefined;
    let headers: Readonly<Record<string, string>> | undefined;
    const readToken = () => (token === undefined ? (token = tokens.read()) : token);
    return {
      token: readToken,
      headers: () => (headers ??= headersIn(passes.read())),
      tokens: {
        read: readToken,
        keep(given) {
          token = given;
          tokens.keep(given);
        },
        forget() {
          token = null;
          return tokens.forget();
        },
      },
      get passes() {
        return headers === undefined ? passes.has() : Object.keys(headers).length > 0;
      },
      lendHeaders(given) {
        headers = given;
      },
      keepHeaders(given) {
        headers = given ?? {};
        if (given === null) return passes.forget();
        passes.keep(
          Object.entries(given)
            .map(([name, value]) => `${name}: ${value}`)
            .join("\n"),
        );
        return true;
      },
      forget() {
        token = null;
        headers = {};
        // Both, whatever comes of the first.
        const gone = [tokens.forget(), passes.forget()];
        return gone.every(Boolean);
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

function headersIn(kept: string | null): Readonly<Record<string, string>> {
  const read = readHeaders(kept ?? "");
  return read.ok ? read.headers : {};
}
