import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TokenStore } from "./remote-link.ts";

/** The system's own keeper of secrets: Electron's `safeStorage`. */
export type Vault = {
  /** Whether what it encrypts can be read by this user alone. */
  readonly safe: boolean;
  encryptString(text: string): Buffer;
  decryptString(bytes: Buffer): string;
};

/**
 * The tokens of the servers elsewhere (#270), each under its address in the file at `path`,
 * encrypted by the system. Where the system has no keeper of secrets, none is written: it is typed
 * again at each start.
 */
export function createTokenStore(path: string, origin: string, vault: Vault): TokenStore {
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
  function write(kept: Record<string, string>): void {
    try {
      if (Object.keys(kept).length === 0) return rmSync(path, { force: true });
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify(kept), { mode: 0o600 });
    } catch (error) {
      // The window goes on with the token it has.
      console.error("The token could not be kept:", error);
    }
  }
  return {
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
        console.error("The token could not be kept:", error);
      }
    },
    forget() {
      const { [origin]: _, ...others } = read();
      write(others);
    },
  };
}
