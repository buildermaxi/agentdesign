import { DEFAULT_FILES_LIMIT, type KnownFile } from "./app.ts";
import type { ListedDesign, Projects } from "./projects.ts";

// What list_files answers with: a page of files, the latest changed first.

export type FilesAsked = {
  query?: string | undefined;
  limit?: number | undefined;
  cursor?: string | undefined;
};

/** Where a file sorts: by `modified` (newest first, missing last), then by path. */
type FileKey = Pick<KnownFile, "modified" | "path">;

/** The page asked for of `files`, and what list_files says of the rest. */
type FilesPage<File> = { page: File[]; counts: { total: number; nextCursor?: string } };

/** Of a `cursor` that is one (`isFilesCursor`). */
export function pageOfFiles<File extends FileKey & { name: string }>(
  files: readonly File[],
  { query, limit = DEFAULT_FILES_LIMIT, cursor }: FilesAsked,
): FilesPage<File> {
  const after = cursor === undefined ? undefined : readFilesCursor(cursor);
  const needle = query?.toLowerCase();
  const matching = files
    .filter((file) => needle === undefined || file.name.toLowerCase().includes(needle))
    .toSorted(compareFiles);
  const next =
    after === undefined ? 0 : matching.findIndex((file) => compareFiles(file, after) > 0);
  const from = next === -1 ? matching.length : next;
  const page = matching.slice(from, from + limit);
  const last = page.at(-1);
  const total = matching.length;
  const more = last !== undefined && from + limit < total;
  return { page, counts: more ? { total, nextCursor: filesCursor(last) } : { total } };
}

/**
 * The projects of a server and their designs: those of `only`, or of all that its caller may reach. `null`:
 * the access to `only` ended meanwhile.
 */
export async function pageOfDesigns(
  projects: Projects,
  only: string | undefined,
  asked: FilesAsked,
): Promise<Record<string, unknown> | null> {
  const reachable = () => projects.list().filter(({ id }) => only === undefined || id === only);
  const there = reachable();
  if (only !== undefined && there.length === 0) return null;
  const found = await Promise.all(there.map(({ id }) => projects.designs(id)));
  const designs = there.flatMap(({ id }, i) =>
    (found[i] ?? []).map((design) => Object.assign(design, { project: id })),
  );
  const paged = pageOfFiles(designs, asked);
  const counts = await pagesOf(paged.page);
  const files = paged.page.map((design) => described(design, counts.get(design) ?? null));
  // Reading them takes time: what an access that changed meanwhile no longer gives is not told.
  if (JSON.stringify(reachable()) !== JSON.stringify(there)) {
    return pageOfDesigns(projects, only, asked);
  }
  const told = there.map(({ id, name, writes }, i) =>
    found[i] === null ? { id, name, writes, unavailable: true } : { id, name, writes },
  );
  return { projects: told, files, ...paged.counts };
}

type DesignOfProject = ListedDesign & { project: string };

/** How many pages each of `designs` has: one file of a project at a time, as each is read whole. */
async function pagesOf(designs: readonly DesignOfProject[]) {
  const counts = new Map<DesignOfProject, number | null>();
  const byProject = Map.groupBy(designs, ({ project }) => project);
  await Promise.all(
    [...byProject.values()].map(async (its) => {
      // oxlint-disable-next-line no-await-in-loop -- one file at a time
      for (const design of its) counts.set(design, await design.pages());
    }),
  );
  return counts;
}

function described(design: DesignOfProject, pages: number | null) {
  const { project, path, name, modified, missing, open, active } = design;
  return {
    project,
    path,
    name,
    modified,
    pages,
    missing,
    ...(open ? { open } : {}),
    ...(active ? { active } : {}),
  };
}

function compareFiles(a: FileKey, b: FileKey): number {
  if (a.modified !== b.modified) {
    if (a.modified === null) return 1;
    if (b.modified === null) return -1;
    const order = Date.parse(b.modified) - Date.parse(a.modified);
    if (order !== 0) return order;
  }
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/**
 * The cursor after `file`: its sort key, so the next page starts after it even when files were
 * added or removed between the calls.
 */
function filesCursor(file: FileKey): string {
  return Buffer.from(JSON.stringify([file.modified, file.path]), "utf8").toString("base64url");
}

function readFilesCursor(cursor: string): FileKey | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length !== 2) return undefined;
  const [modified, path] = parsed as unknown[];
  if (typeof path !== "string") return undefined;
  if (modified !== null && (typeof modified !== "string" || Number.isNaN(Date.parse(modified)))) {
    return undefined;
  }
  return { modified, path };
}

/** Whether `cursor` is a `nextCursor` that list_files gave. */
export const isFilesCursor = (cursor: string) => readFilesCursor(cursor) !== undefined;
