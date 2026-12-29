import { readSchemaVersion } from "@opendesign/core";
import { join } from "node:path";
import { ACCESS_FILE, lookAtAccess } from "./access-store.ts";
import { errorMessage } from "./atomic-write.ts";
import { readTextFile } from "./files.ts";
import { designsIn } from "./workspace.ts";

/**
 * The files of the data folder `data`, and of its projects, that a newer agentdesign wrote in a format
 * this one does not read. Asked before a version that may be older takes over (`update`). Only read:
 * nothing is changed, whichever version wrote it. What cannot be looked at is told too, with why: it may be
 * of a newer one. What is there and damaged is another matter, and is not told.
 */
export async function newerData(data: string): Promise<string[]> {
  let access: ReturnType<typeof lookAtAccess>;
  try {
    access = lookAtAccess(data);
  } catch (error) {
    return [unseen(join(data, ACCESS_FILE), errorMessage(error))];
  }
  if (access === undefined) return [];
  // Which projects there are is in there: no more can be known.
  if (access.newer) return [access.file];
  const newer: string[] = [];
  const failed = (folder: string, error: unknown) => {
    if (codeOf(error) !== "ENOENT") newer.push(unseen(folder, errorMessage(error)));
  };
  const designs = await Promise.all(access.folders.map((folder) => designsIn(folder, failed)));
  for (const design of designs.flat()) {
    // oxlint-disable-next-line no-await-in-loop -- one design in memory at a time
    const read = await readTextFile(design);
    if (read.ok ? isNewer(read.text) : read.missing !== true) {
      newer.push(read.ok ? design : unseen(design, read.message));
    }
  }
  return newer;
}

const codeOf = (error: unknown) => (error as { code?: unknown } | null)?.code;
const unseen = (path: string, why: string) => `${path}: it cannot be looked at (${why})`;

function isNewer(text: string): boolean {
  try {
    const read = readSchemaVersion(JSON.parse(text));
    return !read.ok && read.reason === "too-new";
  } catch {
    return false;
  }
}
