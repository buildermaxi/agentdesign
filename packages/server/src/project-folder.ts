import * as fs from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { AccessStore, Project } from "./access-store.ts";
import { errorMessage } from "./atomic-write.ts";
import { designsIn } from "./workspace.ts";

/** Where the images and fonts of project `id` are, in the server's data folder. */
export const projectData = (data: string, id: string): string => join(data, "projects", id);

/**
 * Whether `folder` can be a project's: nothing in it is another's, or the server's own. `data`: the
 * server's data folder. `others`: the other projects. Gives the folder, links resolved. Asked when
 * it is added, and again each time it is opened: a link may have taken its place since.
 */
export async function checkProjectFolder(
  folder: string,
  data: string,
  others: readonly Project[],
): Promise<{ ok: true; folder: string } | { ok: false; message: string }> {
  let root: string;
  try {
    root = await fs.realpath(folder);
    if (!(await fs.stat(root)).isDirectory()) {
      return { ok: false, message: `${folder} is not a folder.` };
    }
    if (overlap(root, await fs.realpath(data))) {
      return {
        ok: false,
        message: `${root} and the server's own folder, ${data}, hold one another.`,
      };
    }
  } catch (error) {
    return { ok: false, message: `Cannot use ${folder}: ${errorMessage(error)}` };
  }
  for (const other of others) {
    // oxlint-disable-next-line no-await-in-loop -- a few folders, one after the other
    const there = await fs.realpath(other.folder).catch(() => other.folder);
    if (overlap(root, there) || overlap(root, other.folder)) {
      return {
        ok: false,
        message: `${root} and the folder of project "${other.name}", ${there}, hold one another.`,
      };
    }
  }
  return { ok: true, folder: root };
}

/** Whether one is the other, or in it. */
function overlap(a: string, b: string): boolean {
  return holds(a, b) || holds(b, a);
}

function holds(folder: string, path: string): boolean {
  const from = relative(folder, path);
  return from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from);
}

/**
 * Gives an ID to every design of the project's folder with none, and forgets those of the files that
 * are gone. A file that was moved gets another. No access changes (`AccessStore.catalogue`).
 */
export async function catalogueProject(
  store: AccessStore,
  { id, folder }: Project,
): Promise<{ added: number; removed: number }> {
  const found = await designsIn(folder);
  const paths = found.map((path) => relative(folder, path).split(sep).join("/"));
  const there = new Set(paths);
  // Listed nowhere, the versions kept aside of a design have an ID too, once it was given.
  const aside = new Set<string>();
  const known = store.documents(id).filter((path) => !there.has(path));
  await Promise.all(
    known.map(async (path) => {
      const stats = await fs.lstat(join(folder, path)).catch(() => null);
      if (stats?.isFile() === true) aside.add(path);
    }),
  );
  return store.catalogue(id, paths, (path) => there.has(path) || aside.has(path));
}
