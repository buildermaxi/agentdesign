import { readSchemaVersion } from "@opendesign/core";
import * as fs from "node:fs/promises";
import { accessIsNewer, openAccessStore } from "./access-store.ts";
import { designsIn } from "./workspace.ts";

/**
 * The files of the data folder `data`, and of its projects, that a newer agentdesign wrote in a format
 * this one does not read. Asked before a version that may be older takes over (`update`). Only read:
 * nothing is changed, whichever version wrote it. What is damaged is another matter, and is not told.
 */
export async function newerData(data: string): Promise<string[]> {
  const access = accessIsNewer(data);
  // Which projects there are is in there: no more can be known.
  if (access !== undefined) return access === null ? [] : [access];
  const store = openAccessStore(data);
  let folders: string[];
  try {
    folders = store.projects().map(({ folder }) => folder);
  } finally {
    store.close();
  }
  const designs = (await Promise.all(folders.map(designsIn))).flat();
  const newer: string[] = [];
  for (const design of designs) {
    // oxlint-disable-next-line no-await-in-loop -- one design in memory at a time
    if (await isNewer(design)) newer.push(design);
  }
  return newer;
}

async function isNewer(design: string): Promise<boolean> {
  try {
    const read = readSchemaVersion(JSON.parse(await fs.readFile(design, "utf8")));
    return !read.ok && read.reason === "too-new";
  } catch {
    return false;
  }
}
