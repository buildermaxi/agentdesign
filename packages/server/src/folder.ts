import { fileFailure, type FileFailure } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { errorMessage } from "./atomic-write.ts";
import { resolvePath } from "./files.ts";

/**
 * The one folder a server reads and writes. Every path a client gives goes through `resolve`, and
 * every path kept goes through `stillLeadsTo` before it is used again: a link put there since would
 * lead out of the folder.
 */
export type ServedFolder = {
  /** Absolute, symbolic links resolved. */
  readonly root: string;
  /** The file `path` leads to, links followed, or `invalid-path` when that is outside the folder. */
  resolve(path: string): Promise<{ ok: true; path: string } | FileFailure>;
  /** Whether `path`, which `resolve` gave, still leads to itself: no link took its place. */
  stillLeadsTo(path: string): Promise<boolean>;
};

/** The folder at `path`, which must exist. */
export async function serveFolder(
  path: string,
): Promise<{ ok: true; folder: ServedFolder } | { ok: false; message: string }> {
  let root: string;
  try {
    root = await fs.realpath(path);
    if (!(await fs.stat(root)).isDirectory()) {
      return { ok: false, message: `${path} is not a folder.` };
    }
  } catch (error) {
    return { ok: false, message: `Cannot serve ${path}: ${errorMessage(error)}` };
  }
  return {
    ok: true,
    folder: {
      root,
      async resolve(given) {
        const target = await resolvePath(given);
        if (isInside(root, target)) return { ok: true, path: target };
        return fileFailure(
          "invalid-path",
          `\`${given}\` leads outside the folder served, \`${root}\`: nothing was done. Give a ` +
            "path inside it.",
        );
      },
      stillLeadsTo: async (known) => (await resolvePath(known)) === known,
    },
  };
}

/** Whether `path` is under `root`, both absolute and resolved. `root` itself is not. */
function isInside(root: string, path: string): boolean {
  const from = relative(root, path);
  return from !== "" && from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}
