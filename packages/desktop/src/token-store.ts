import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TokenStore } from "./remote-link.ts";

/** A `TokenStore` that also tells whether something is kept, without asking the system to read it. */
export type SecretStore = TokenStore & { has(): boolean };

/** The system's own keeper of secrets: Electron's `safeStorage`. */
export type Vault = {
  /** Whether what it encrypts can be read by this user alone. */
  readonly safe: boolean;
  encryptString(text: string): Buffer;
  decryptString(bytes: Buffer): string;
};

/**
 * The secrets of the servers elsewhere, one for each under its address in the file at `path`,
 * encrypted by the system. Where the system has no keeper of secrets, none is written: it is given
 * again at each start.
 */
export function createSecretStore(path: string, origin: string, vault: Vault): SecretStore {
  const read = (): Record<string, string> => {
    try {
      const kept: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (typeof kept !== "object" || kept === null || Array.isArray(kept)) return {};
      return Object.fromEntries(
        Object.entries(kept).filter((one): one is [string, string] => typeof one[1] === "string"),
      );
    } catch {
      return {};
    }
  };
  /** False when the file stays as it was. */
  function write(kept: Record<string, string>): boolean {
    try {
      if (Object.keys(kept).length === 0) rmSync(path, { force: true });
      else {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, JSON.stringify(kept), { mode: 0o600 });
      }
      return true;
    } catch (error) {
      // The window goes on with the token it has.
      console.error("The secrets of the servers could not be written:", error);
      return false;
    }
  }
  return {
    has: () => vault.safe && read()[origin] !== undefined,
    read() {
      const kept = read()[origin];
      if (kept === undefined || !vault.safe) return null;
      try {
        return vault.decryptString(Buffer.from(kept, "base64"));
      } catch {
        // The system's key is another one since.
        return null;
      }
    },
    keep(token) {
      if (!vault.safe) return;
      try {
        write({ ...read(), [origin]: vault.encryptString(token).toString("base64") });
      } catch (error) {
        console.error("A secret of a server could not be kept:", error);
      }
    },
    forget() {
      const { [origin]: mine, ...others } = read();
      return mine === undefined || write(others);
    },
  };
}
