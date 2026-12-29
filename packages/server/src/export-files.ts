import { type ExportFiles, type FileFailure, fileFailure } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { dirname } from "node:path";
import { createFileAtomic, writeFileAtomic } from "./atomic-write.ts";
import { createFolder } from "./files.ts";
import type { ServedFolder } from "./folder.ts";

const LINKED = "a symbolic link is in its path.";

const notWritten = (path: string, message: string) =>
  fileFailure("write-failed", `Could not write \`${path}\`: ${message}`);

/** Why nothing is written at `path` for what is there, if so. */
async function inTheWay(path: string, overwrite: boolean): Promise<FileFailure | undefined> {
  const there = await fs.lstat(path).catch(() => null);
  if (there === null) return undefined;
  if (!overwrite) {
    return fileFailure(
      "already-exists",
      `\`${path}\` already exists: it was left as it is. Give another path, or \`overwrite: true\` to replace it.`,
    );
  }
  return there.isFile() ? undefined : notWritten(path, "it is not a file.");
}

/** The exports of designs, in the folder a server may write in (#5): as `create_file` writes there. */
export function createExportFiles(folder: ServedFolder): ExportFiles {
  return {
    async place(given, overwrite) {
      const resolved = await folder.resolve(given);
      if (!resolved.ok) return resolved;
      return (await inTheWay(resolved.path, overwrite)) ?? resolved;
    },
    async write(path, bytes, overwrite) {
      const linked = async () => ((await folder.stillLeadsTo(path)) ? null : LINKED);
      // Before a folder is created too: a link put there during the render would lead it elsewhere.
      const led = await linked();
      if (led !== null) return notWritten(path, led);
      const parent = await createFolder(dirname(path));
      if (!parent.ok) {
        return notWritten(path, `its folder could not be created: ${parent.message}`);
      }
      if (overwrite) {
        const refused = (await linked()) ?? (await inTheWay(path, true));
        if (typeof refused === "string") return notWritten(path, refused);
        if (refused !== undefined) return refused;
        const written = await writeFileAtomic(path, bytes, undefined, linked);
        return written.ok ? { ok: true } : notWritten(path, written.message);
      }
      const refused = await linked();
      if (refused !== null) return notWritten(path, refused);
      const created = await createFileAtomic(path, bytes);
      if (created.ok) return { ok: true };
      const taken = created.exists ? await inTheWay(path, false) : undefined;
      return taken ?? notWritten(path, created.message);
    },
  };
}
