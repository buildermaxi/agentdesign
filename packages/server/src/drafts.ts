import { DESIGN_EXTENSION } from "@opendesign/core";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createFileAtomic, errorMessage } from "./atomic-write.ts";
import { withEnding } from "./files.ts";

/**
 * The folder, beside a design, of its versions that could not be saved (#263). Each is a design like
 * any other: `open_file` opens it.
 */
export const RECOVERY_FOLDER = ".opendesign-recovery";

// The stem can be cut at the filesystem's byte limit. Keep a key of the whole name in the suffix.
const keyOf = (path: string) =>
  createHash("sha256").update(basename(path)).digest("hex").slice(0, 24);
const MARK =
  /\.([0-9a-f]{24})\.(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}-\d{12})-[0-9a-f]{8}\.opendesign$/;
const LEGACY = /^\.(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2})-[0-9a-f]{8}\.opendesign$/;
let serial = 0;

/** The path of a new draft of the design at `path`. */
export function draftPathFor(path: string, time: Date): string {
  const when = time.toISOString().slice(0, 23).replaceAll(":", "-");
  // A single host can keep several versions in the same millisecond.
  const order = String(++serial).padStart(12, "0");
  const mark = `.${keyOf(path)}.${when}-${order}-${randomBytes(4).toString("hex")}${DESIGN_EXTENSION}`;
  return withEnding(join(folderOf(path), stemOf(path)), mark);
}

/**
 * Writes `text` at `draft`, which `draftPathFor` gave for the design at `path`, never over anything.
 * It has the permissions of that design, or is its owner's alone once that is gone. Never throws.
 */
export async function writeDraft(
  path: string,
  draft: string,
  text: string,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const folder = dirname(draft);
  try {
    // Not recursive: a design's own folder that is gone stays so.
    await fs.mkdir(folder).catch(async (error: unknown) => {
      // A link there could lead anywhere.
      if (!(await fs.lstat(folder).catch(() => null))?.isDirectory()) throw error;
    });
  } catch (error) {
    return { ok: false, message: errorMessage(error) };
  }
  // Left out of version control, itself included. Without it, a draft is kept all the same.
  await fs.writeFile(join(folder, ".gitignore"), "*\n", { flag: "wx" }).catch(() => undefined);
  const mode = await fs.stat(path).then(
    (stats) => stats.mode & 0o777,
    () => 0o600,
  );
  const created = await createFileAtomic(draft, text, undefined, mode);
  return created.ok ? created : { ok: false, message: created.message };
}

/** The drafts of the design at `path` that are still there, the newest first. */
export async function draftsOf(path: string): Promise<string[]> {
  const folder = folderOf(path);
  if (!(await fs.lstat(folder).catch(() => null))?.isDirectory()) return [];
  const names = await fs.readdir(folder).catch(() => []);
  const key = keyOf(path);
  const stem = legacyStem(path);
  const versions: { name: string; when: string }[] = [];
  const legacy: typeof versions = [];
  for (const name of names) {
    const match = MARK.exec(name);
    if (match !== null) {
      if (match[1] === key && match[2] !== undefined) versions.push({ name, when: match[2] });
    } else if (name.startsWith(stem)) {
      const when = LEGACY.exec(name.slice(stem.length))?.[1];
      if (when !== undefined) legacy.push({ name, when });
    }
  }
  // Old names have no key. If the original could have been shortened, check for another
  // design with the same prefix before assigning those versions to this one.
  if (legacy.length > 0 && (await unambiguous(path, stem))) versions.push(...legacy);
  return versions
    .toSorted((a, b) => b.when.localeCompare(a.when))
    .map(({ name }) => join(folder, name));
}

const OLD_SUFFIX = ".1970-01-01T00-00-00-00000000.opendesign";
function legacyStem(path: string): string {
  return basename(withEnding(join(dirname(path), stemOf(path)), OLD_SUFFIX)).slice(
    0,
    -OLD_SUFFIX.length,
  );
}

async function unambiguous(path: string, stem: string): Promise<boolean> {
  const names = await fs.readdir(dirname(path)).catch(() => null);
  return (
    names !== null &&
    !names.some(
      (name) =>
        name !== basename(path) &&
        name.startsWith(stem) &&
        name.endsWith(DESIGN_EXTENSION) &&
        legacyStem(name) === stem,
    )
  );
}

const folderOf = (path: string) => join(dirname(path), RECOVERY_FOLDER);
const stemOf = (path: string) => basename(path, DESIGN_EXTENSION);

/** Why nothing is put in `folder`: what is there now may be anywhere. */
export const linked = (folder: string) => `a symbolic link took the place of \`${folder}\`.`;
