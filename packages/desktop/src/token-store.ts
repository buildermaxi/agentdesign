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
  /**
   * What the file holds, nothing for a damaged one; `null` when there is no file. Throws when it
   * cannot be read: what it holds is not known then.
   */
  function read(): Record<string, string> | null {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    try {
      const kept: unknown = JSON.parse(text);
      if (typeof kept !== "object" || kept === null || Array.isArray(kept)) return {};
      return Object.fromEntries(
        Object.entries(kept).filter((one): one is [string, string] => typeof one[1] === "string"),
      );
    } catch {
      return {};
    }
  }
  /** This server's, as it is on the disk. */
  function own(): string | undefined {
    try {
      return read()?.[origin];
    } catch (error) {
      console.error("The secrets of the servers could not be read:", error);
      return undefined;
    }
  }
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
    has: () => vault.safe && own() !== undefined,
    read() {
      const kept = own();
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
      try {
        const all = read();
        if (all === null) return true;
        const { [origin]: mine, ...others } = all;
        // With no other server in it, the file goes: a damaged one may hold anything.
        if (mine === undefined && Object.keys(others).length > 0) return true;
        return write(others);
      } catch (error) {
        console.error("The secrets of the servers could not be read:", error);
        return false;
      }
    },
  };
}
