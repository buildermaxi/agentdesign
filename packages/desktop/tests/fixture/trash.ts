import { realpath, rename } from "node:fs/promises";
import { basename, join, sep } from "node:path";

/**
 * The Trash of the run in `folder`, which goes with it at the end: a file from elsewhere, opened from this
 * window, would be lost there, where a person who deletes it expects to find it again.
 */
export function trashOf(folder: string): (path: string) => Promise<void> {
  return async (path) => {
    if (!(await realpath(path)).startsWith(`${await realpath(folder)}${sep}`)) {
      throw new Error("it is not one of dev:fixture's: it stays where it is");
    }
    await rename(path, join(folder, "trash", `${Date.now()} ${basename(path)}`));
  };
}
