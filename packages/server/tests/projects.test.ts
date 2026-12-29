import { afterEach, describe, expect, test } from "bun:test";
import {
  createDocument,
  createSession,
  type Document,
  getPages,
  openDocument,
  serializeDocument,
} from "@opendesign/core";
import { sha256 } from "@opendesign/mcp";
import { readdirSync } from "node:fs";
import {
  link as hardLink,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFileAtomic } from "../src/atomic-write.ts";
import { backupBeforeMigration, readTextFile } from "../src/files.ts";
import { openProjects, type Projects, type ProjectsOptions } from "../src/projects.ts";
import { openThumbnails } from "../src/thumbnails.ts";

const folders: string[] = [];
const openedProjects: Projects[] = [];
afterEach(async () => {
  // A listing or an opening saves the record without waiting for it: a folder being removed must
  // not get its file (#54).
  await Promise.all(openedProjects.splice(0).map((projects) => projects.settled()));
  await Promise.all(
    folders.splice(0).map((folder) => rm(folder, { recursive: true, force: true })),
  );
});

async function temporary(): Promise<string> {
  const { realpath } = await import("node:fs/promises");
  const folder = await realpath(await mkdtemp(join(tmpdir(), "opendesign-projects-")));
  folders.push(folder);
  return folder;
}

/** `openProjects`, its record's writes waited for before the test's folders go. */
async function openTestProjects(options: ProjectsOptions): Promise<Projects> {
  const projects = await openProjects(options);
  openedProjects.push(projects);
  return projects;
}

/** A document of `pages` pages, the first holding an artboard when `artboard`. */
function design(pages = 1, artboard = true): string {
  const session = createSession({ document: createDocument(), sessionSuffix: "t" });
  const at = { author: { kind: "human" } as const, time: 0 };
  let first: string | undefined;
  for (let index = 0; index < pages; index++) {
    const created = session.execute("createPage", { name: `Page ${index + 1}` }, at);
    if (!created.ok) throw new Error(created.message);
    first ??= (created.output as { pageId: string }).pageId;
  }
  if (artboard && first !== undefined) {
    const made = session.execute(
      "createArtboard",
      { pageId: first, name: "A", width: 40, height: 30 },
      at,
    );
    if (!made.ok) throw new Error(made.message);
  }
  return serializeDocument(session.document as Document);
}

/** A projects folder with three designs, and one known design elsewhere. */
async function setUp(options: Partial<ProjectsOptions> = {}) {
  const root = await temporary();
  const folder = join(root, "agentdesign");
  const elsewhere = join(root, "elsewhere");
  await mkdir(folder);
  await mkdir(elsewhere);
  await writeFile(join(folder, "Wallet.opendesign"), design(3));
  await writeFile(join(folder, "Change.opendesign"), design(2));
  await writeFile(join(folder, "Ciel.opendesign"), design(1, false));
  // Not designs: another extension, a hidden temporary file, a folder.
  await writeFile(join(folder, "notes.txt"), "x");
  await writeFile(join(folder, ".Wallet.opendesign.abc.tmp"), "x");
  await mkdir(join(folder, "Sub.opendesign"));
  const known = join(elsewhere, "Poster.opendesign");
  await writeFile(known, design(1));
  const knownFiles = new Set([known]);
  const trashed: string[] = [];
  const recorded: string[] = [];
  let clock = Date.parse("2026-12-14T10:00:00.000Z");
  const projects = await openTestProjects({
    recordPath: join(root, "projects.json"),
    defaultFolder: folder,
    knownFiles: () => knownFiles,
    async trashItem(path) {
      trashed.push(path);
      await rm(path);
    },
    recordFile: (path) => recorded.push(path),
    now: () => new Date((clock += 1000)),
    ...options,
  });
  const names = async () =>
    (await projects.list()).map((entry) => entry.name).toSorted((a, b) => a.localeCompare(b));
  return { root, folder, elsewhere, known, knownFiles, projects, trashed, recorded, names };
}

describe("the projects Home lists", () => {
  test("the designs of the folder and the known files, with their details; a deleted one is missing", async () => {
    const s = await setUp();
    const listed = await s.projects.list();
    expect(listed.map((entry) => entry.name).toSorted()).toEqual([
      "Change",
      "Ciel",
      "Poster",
      "Wallet",
    ]);
    const wallet = listed.find((entry) => entry.name === "Wallet");
    expect(wallet).toMatchObject({
      path: join(s.folder, "Wallet.opendesign"),
      pages: 3,
      missing: false,
      opened: null,
      thumbnail: null,
    });
    expect(wallet?.modified).toBe(
      (await stat(join(s.folder, "Wallet.opendesign"))).mtime.toISOString(),
    );

    await rm(s.known);
    const after = await s.projects.list();
    expect(after.find((entry) => entry.name === "Poster")).toMatchObject({
      missing: true,
      modified: null,
      pages: null,
    });
  });

  test("a file that is not a document is listed without a page count", async () => {
    const s = await setUp();
    await writeFile(join(s.folder, "Broken.opendesign"), "{ not json");
    const broken = (await s.projects.list()).find((entry) => entry.name === "Broken");
    expect(broken).toMatchObject({ pages: null, missing: false, thumbnail: null });
  });

  test("a file whose first page has no artboard is empty; one that could not be read is not", async () => {
    const s = await setUp();
    await writeFile(join(s.folder, "Broken.opendesign"), "{ not json");
    await rm(s.known);
    const empty = Object.fromEntries((await s.projects.list()).map((e) => [e.name, e.empty]));
    expect(empty).toEqual({
      Wallet: false,
      Change: false,
      Ciel: true,
      Broken: false,
      Poster: false,
    });
  });

  test("a projects folder that does not exist lists the known files only", async () => {
    const s = await setUp({ defaultFolder: "/nowhere/agentdesign" });
    expect(await s.names()).toEqual(["Poster"]);
  });

  test("a folder reached through a link lists each file once, by its real path", async () => {
    const s = await setUp();
    const link = join(s.root, "link");
    await symlink(s.folder, link);
    await s.projects.setFolder(link);
    s.projects.opened(join(s.folder, "Wallet.opendesign"));
    const listed = await s.projects.list();
    expect(listed.filter((entry) => entry.name === "Wallet")).toHaveLength(1);
    expect(listed.find((entry) => entry.name === "Wallet")?.path).toBe(
      join(s.folder, "Wallet.opendesign"),
    );
  });

  test("records when a file was opened, across a restart, with the folder picked", async () => {
    const s = await setUp();
    s.projects.opened(join(s.folder, "Ciel.opendesign"));
    await s.projects.setFolder(s.elsewhere);
    await s.projects.settled();
    const again = await openTestProjects({
      recordPath: join(s.root, "projects.json"),
      defaultFolder: s.folder,
      knownFiles: () => [join(s.folder, "Ciel.opendesign")],
      trashItem: async () => undefined,
    });
    expect(again.folder()).toBe(s.elsewhere);
    const ciel = (await again.list()).find((entry) => entry.name === "Ciel");
    expect(ciel?.opened).toBe("2026-12-14T10:00:01.000Z");
  });

  test("a file opened, then deleted, is missing until removed from the list", async () => {
    const s = await setUp();
    const lost = join(s.elsewhere, "Lost.opendesign");
    await writeFile(lost, design());
    // Opened: the image record knows it too.
    s.projects.opened(lost);
    s.knownFiles.add(lost);
    await rm(lost);
    expect((await s.projects.list()).find((entry) => entry.name === "Lost")?.missing).toBe(true);
    // A file that is still there is not removed.
    const outcome = await s.projects.forget([lost, join(s.folder, "Wallet.opendesign")]);
    expect(outcome.message).toBe("Removed 1 file from the list. 1 file kept: it is there again.");
    expect(await s.names()).toEqual(["Change", "Ciel", "Poster", "Wallet"]);
    // Back on disk, it shows again.
    await writeFile(lost, design());
    expect(await s.names()).toEqual(["Change", "Ciel", "Lost", "Poster", "Wallet"]);
  });
});

describe("Home's actions on disk", () => {
  test("rename moves the file, refuses a name taken or invalid, and keeps the last opening", async () => {
    const s = await setUp();
    await s.projects.list();
    const change = join(s.folder, "Change.opendesign");
    const text = await readFile(change, "utf8");
    s.projects.opened(change);

    const taken = await s.projects.rename(change, "Wallet");
    expect(taken).toEqual({
      ok: false,
      message: "Could not rename Change.opendesign: Wallet.opendesign already exists.",
    });
    expect(await readFile(change, "utf8")).toBe(text);
    expect((await s.projects.rename(change, "a/b")).ok).toBe(false);

    const done = await s.projects.rename(change, "Change — v2");
    const target = join(s.folder, "Change — v2.opendesign");
    expect(done).toEqual({
      ok: true,
      message: "Renamed Change.opendesign to Change — v2.opendesign.",
      path: target,
    });
    expect(await readFile(target, "utf8")).toBe(text);
    expect(await stat(change).catch(() => null)).toBeNull();
    expect(s.recorded).toEqual([target]);
    const listed = await s.projects.list();
    // The old path is no missing card: it was renamed, not lost.
    expect(listed.map((entry) => entry.name).toSorted()).toEqual([
      "Change — v2",
      "Ciel",
      "Poster",
      "Wallet",
    ]);
    expect(listed.find((entry) => entry.path === target)?.opened).toBe("2026-12-14T10:00:01.000Z");
  });

  test("rename of a known file whose old path the image record keeps shows no missing card", async () => {
    const s = await setUp();
    await s.projects.list();
    const target = join(s.elsewhere, "Poster 2.opendesign");
    expect((await s.projects.rename(s.known, "Poster 2")).ok).toBe(true);
    // The image record still names the old path, as it does until a cleanup forgets it.
    s.knownFiles.add(target);
    expect(await s.names()).toEqual(["Change", "Ciel", "Poster 2", "Wallet"]);
  });

  test("duplicate copies next to the original under a free name", async () => {
    const s = await setUp();
    await s.projects.list();
    const wallet = join(s.folder, "Wallet.opendesign");
    const first = await s.projects.duplicate(wallet);
    const second = await s.projects.duplicate(wallet);
    expect(first.path).toBe(join(s.folder, "Wallet copy.opendesign"));
    expect(second.path).toBe(join(s.folder, "Wallet copy 2.opendesign"));
    expect(second.message).toBe("Duplicated Wallet.opendesign as Wallet copy 2.opendesign.");
    expect(await readFile(second.path ?? "", "utf8")).toBe(await readFile(wallet, "utf8"));
    expect(s.recorded).toEqual([first.path ?? "", second.path ?? ""]);
    expect(await s.names()).toEqual([
      "Change",
      "Ciel",
      "Poster",
      "Wallet",
      "Wallet copy",
      "Wallet copy 2",
    ]);
  });

  test("Trash moves the files away, and they leave the list", async () => {
    const s = await setUp();
    await s.projects.list();
    const paths = [join(s.folder, "Change.opendesign"), s.known];
    const outcome = await s.projects.trash(paths);
    expect(outcome).toEqual({ ok: true, message: "Moved 2 files to the Trash." });
    expect(s.trashed).toEqual(paths);
    // The image record still names the known file: it is not a missing card.
    expect(await s.names()).toEqual(["Ciel", "Wallet"]);
  });

  test("a file the Trash refuses stays, and the message says why", async () => {
    const s = await setUp({
      async trashItem() {
        throw new Error("no Trash here");
      },
    });
    await s.projects.list();
    const outcome = await s.projects.trash([join(s.folder, "Ciel.opendesign")]);
    expect(outcome).toEqual({
      ok: false,
      message: "Could not move Ciel.opendesign (no Trash here) to the Trash.",
    });
    expect(await s.names()).toEqual(["Change", "Ciel", "Poster", "Wallet"]);
  });
});

async function withThumbnails() {
  const root = await temporary();
  const captures: string[] = [];
  let fail = false;
  const thumbnails = await openThumbnails({
    folder: join(root, "thumbnails"),
    async capture(_page, nodeId) {
      captures.push(nodeId);
      return fail ? null : new TextEncoder().encode(`png of ${nodeId}`);
    },
    warn: () => undefined,
  });
  const s = await setUp({ thumbnails });
  return {
    ...s,
    thumbnails,
    captures,
    failing: (value: boolean) => (fail = value),
    thumbnailOf: async (name: string) =>
      (await s.projects.list()).find((entry) => entry.name === name)?.thumbnail,
  };
}

describe("thumbnails", () => {
  test("each file with an artboard gets one, rendered once per content hash, off the list", async () => {
    const t = await withThumbnails();
    // The first listing asks for them: none is there yet.
    expect(await t.thumbnailOf("Wallet")).toBeNull();
    await t.thumbnails.settled();
    // Wallet, Change and Poster have an artboard; Ciel has none.
    expect(t.captures).toHaveLength(3);
    const wallet = join(t.folder, "Wallet.opendesign");
    const hash = sha256(new Uint8Array(await readFile(wallet)));
    expect(await t.thumbnailOf("Wallet")).toBe(hash);
    expect(await t.thumbnailOf("Ciel")).toBeNull();
    expect(new TextDecoder().decode((await t.thumbnails.read(hash)) ?? new Uint8Array())).toMatch(
      /^png of /,
    );
    // Listed again and again: nothing is rendered again.
    await t.projects.list();
    await t.thumbnails.settled();
    expect(t.captures).toHaveLength(3);

    // The file changes: a new hash, a new thumbnail, the old one removed once listed again.
    await writeFile(wallet, design(4));
    expect(await t.thumbnailOf("Wallet")).toBeNull();
    await t.thumbnails.settled();
    expect(t.captures).toHaveLength(4);
    const fresh = await t.thumbnailOf("Wallet");
    expect(fresh).not.toBe(hash);
    expect(fresh).toEqual(expect.any(String));
    await t.projects.list();
    await t.thumbnails.settled();
    expect((await readdir(t.thumbnails.folder)).toSorted()).not.toContain(`${hash}.png`);
    expect(t.thumbnails.has(hash)).toBe(false);
  });

  test("a failed render is not tried again in the same run", async () => {
    const t = await withThumbnails();
    t.failing(true);
    await t.projects.list();
    await t.thumbnails.settled();
    expect(t.captures).toHaveLength(3);
    t.failing(false);
    await t.projects.list();
    await t.thumbnails.settled();
    expect(t.captures).toHaveLength(3);
  });

  test("a cached thumbnail survives a restart: nothing is rendered again", async () => {
    const t = await withThumbnails();
    await t.projects.list();
    await t.thumbnails.settled();
    const captures: string[] = [];
    const again = await openThumbnails({
      folder: t.thumbnails.folder,
      async capture(_page, nodeId) {
        captures.push(nodeId);
        return new Uint8Array([1]);
      },
    });
    const wallet = join(t.folder, "Wallet.opendesign");
    const hash = sha256(new Uint8Array(await readFile(wallet)));
    expect(again.has(hash)).toBe(true);
    again.want([[hash, wallet]]);
    await again.settled();
    expect(captures).toEqual([]);
  });

  test("an agent's listing renders nothing", async () => {
    const t = await withThumbnails();
    await t.projects.list({ thumbnails: false });
    await t.thumbnails.settled();
    expect(t.captures).toEqual([]);
  });

  test("the latest listing's wants replace those not rendered yet, in its order", async () => {
    const root = await temporary();
    const files: [string, string][] = [];
    for (const [index, name] of ["a", "b", "c", "d"].entries()) {
      const path = join(root, `${name}.opendesign`);
      // oxlint-disable-next-line no-await-in-loop -- a few files, in order
      await writeFile(path, design(index + 1));
      // oxlint-disable-next-line no-await-in-loop -- a few files, in order
      files.push([sha256(new Uint8Array(await readFile(path))), path]);
    }
    const rendered: string[] = [];
    const { promise: first, resolve: release } = Promise.withResolvers<void>();
    const thumbnails = await openThumbnails({
      folder: join(root, "thumbnails"),
      async capture(page) {
        rendered.push(page.html);
        // The first render waits: the next listing arrives meanwhile.
        if (rendered.length === 1) await first;
        return new Uint8Array([1]);
      },
    });
    const [a, b, c, d] = files as [
      [string, string],
      [string, string],
      [string, string],
      [string, string],
    ];
    thumbnails.want([a, b, c]);
    // `a` renders; `b` and `c` wait. The next listing wants `d`, then `b`.
    thumbnails.want([d, b]);
    release();
    await thumbnails.settled();
    expect(rendered).toHaveLength(3);
    expect([a, b, c, d].map(([hash]) => thumbnails.has(hash))).toEqual([true, true, false, true]);
  });
});

describe("review of #166: what Home lists and acts on", () => {
  test("a link named .opendesign to a folder is no project, and no action reaches a folder", async () => {
    const s = await setUp();
    const outside = join(s.root, "Outside");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "x");
    const link = join(s.folder, "Trap.opendesign");
    await symlink(outside, link);
    expect(await s.names()).toEqual(["Change", "Ciel", "Poster", "Wallet"]);
    for (const path of [link, outside]) {
      // oxlint-disable-next-line no-await-in-loop -- one path at a time
      expect((await s.projects.trash([path])).ok).toBe(false);
      // oxlint-disable-next-line no-await-in-loop -- one path at a time
      expect((await s.projects.rename(path, "Moved")).ok).toBe(false);
      // oxlint-disable-next-line no-await-in-loop -- one path at a time
      expect((await s.projects.duplicate(path)).ok).toBe(false);
    }
    expect(s.trashed).toEqual([]);
    expect(await readFile(join(outside, "keep.txt"), "utf8")).toBe("x");
  });

  test("a known file replaced by a folder is missing, and the Trash never takes the folder", async () => {
    const s = await setUp();
    await s.projects.list();
    await rm(s.known);
    await mkdir(s.known);
    const listed = await s.projects.list();
    expect(listed.find((entry) => entry.path === s.known)?.missing).toBe(true);
    expect((await s.projects.trash([s.known])).ok).toBe(false);
    expect(s.trashed).toEqual([]);
    // It can be removed from the list, as a missing file.
    await s.projects.forget([s.known]);
    expect(await s.names()).toEqual(["Change", "Ciel", "Wallet"]);
  });

  test("no action reaches a file Home did not list", async () => {
    const s = await setUp();
    const other = join(s.elsewhere, "Other.opendesign");
    await writeFile(other, design());
    await s.projects.list();
    expect((await s.projects.trash([other])).ok).toBe(false);
    expect((await s.projects.rename(other, "Renamed")).ok).toBe(false);
    expect((await s.projects.duplicate(other)).ok).toBe(false);
    expect(s.trashed).toEqual([]);
    expect(await readFile(other, "utf8")).toBe(design());
    expect(s.projects.listed(other)).toBe(false);
    expect(s.projects.listed(join(s.folder, "Wallet.opendesign"))).toBe(true);
  });

  test("a file of the projects folder deleted outside the app is missing, never opened or not", async () => {
    const s = await setUp();
    await s.projects.list();
    await rm(join(s.folder, "Change.opendesign"));
    const listed = await s.projects.list();
    expect(listed.find((entry) => entry.name === "Change")?.missing).toBe(true);
    // Across a restart too: the app quits once the record's writes ended.
    await s.projects.settled();
    const again = await openTestProjects({
      recordPath: join(s.root, "projects.json"),
      defaultFolder: s.folder,
      knownFiles: () => s.knownFiles,
      trashItem: async () => undefined,
    });
    expect((await again.list()).find((entry) => entry.name === "Change")?.missing).toBe(true);
    await again.forget([join(s.folder, "Change.opendesign")]);
    expect((await again.list()).map((entry) => entry.name).toSorted()).toEqual([
      "Ciel",
      "Poster",
      "Wallet",
    ]);
  });

  test("rename onto another name of the same file (a hard link) is refused, both names kept", async () => {
    const s = await setUp();
    const wallet = join(s.folder, "Wallet.opendesign");
    const twin = join(s.folder, "Twin.opendesign");
    await hardLink(wallet, twin);
    await s.projects.list();
    const outcome = await s.projects.rename(wallet, "Twin");
    expect(outcome).toEqual({
      ok: false,
      message: "Could not rename Wallet.opendesign: Twin.opendesign already exists.",
    });
    expect((await stat(wallet)).isFile()).toBe(true);
    expect((await stat(twin)).isFile()).toBe(true);
  });

  test("with no hard links, rename never replaces a file created meanwhile", async () => {
    const s = await setUp({
      async link(_existing, target) {
        // Another program creates the name between the check and the move.
        await writeFile(target, "someone else's");
        throw Object.assign(new Error("no hard links"), { code: "EPERM" });
      },
    });
    const change = join(s.folder, "Change.opendesign");
    const text = await readFile(change, "utf8");
    await s.projects.list();
    const outcome = await s.projects.rename(change, "Taken");
    expect(outcome.ok).toBe(false);
    expect(await readFile(join(s.folder, "Taken.opendesign"), "utf8")).toBe("someone else's");
    expect(await readFile(change, "utf8")).toBe(text);
  });

  test("with no hard links, rename copies the file under its new name, then removes the old", async () => {
    const s = await setUp({
      async link() {
        throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" });
      },
    });
    const change = join(s.folder, "Change.opendesign");
    const text = await readFile(change, "utf8");
    await s.projects.list();
    expect((await s.projects.rename(change, "Moved")).ok).toBe(true);
    expect(await readFile(join(s.folder, "Moved.opendesign"), "utf8")).toBe(text);
    expect(await stat(change).catch(() => null)).toBeNull();
  });

  test("a hard link refused for another reason renames nothing", async () => {
    const s = await setUp({
      async link() {
        throw Object.assign(new Error("permission denied"), { code: "EACCES" });
      },
    });
    const change = join(s.folder, "Change.opendesign");
    await s.projects.list();
    const outcome = await s.projects.rename(change, "Moved");
    expect(outcome).toEqual({
      ok: false,
      message: "Could not rename Change.opendesign: permission denied",
    });
    expect(await stat(join(s.folder, "Moved.opendesign")).catch(() => null)).toBeNull();
    expect((await stat(change)).isFile()).toBe(true);
  });
});

describe("review of #166: the thumbnails' cache", () => {
  test("a thumbnail pruned renders again when its file is listed again", async () => {
    const t = await withThumbnails();
    await t.projects.list();
    await t.thumbnails.settled();
    expect(t.captures).toHaveLength(3);
    // Another projects folder: Wallet and Change are no longer listed, theirs are pruned.
    const other = join(t.root, "other");
    await mkdir(other);
    await t.projects.setFolder(other);
    await t.projects.list();
    await t.thumbnails.settled();
    const wallet = join(t.folder, "Wallet.opendesign");
    const hash = sha256(new Uint8Array(await readFile(wallet)));
    expect(t.thumbnails.has(hash)).toBe(false);
    // Back: they render again.
    await t.projects.setFolder(t.folder);
    await t.projects.list();
    await t.thumbnails.settled();
    expect(t.captures).toHaveLength(5);
    expect(await t.thumbnailOf("Wallet")).toBe(hash);
  });

  test("settled waits for the files of a prune under way to be removed (#193)", async () => {
    const t = await withThumbnails();
    await t.projects.list();
    await t.thumbnails.settled();
    expect(readdirSync(t.thumbnails.folder)).toHaveLength(3);
    // As a listing asks for it: not waited for.
    void t.thumbnails.prune(new Set());
    await t.thumbnails.settled();
    // Read at once: an asynchronous read would leave the removal time to end.
    expect(readdirSync(t.thumbnails.folder)).toEqual([]);
  });

  test("a prune of an older listing never removes what a later listing rendered", async () => {
    const root = await temporary();
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let calls = 0;
    const thumbnails = await openThumbnails({
      folder: join(root, "thumbnails"),
      async capture() {
        calls++;
        if (calls === 1) await gate;
        return new Uint8Array([1]);
      },
    });
    const s = await setUp({ thumbnails });
    // The first listing renders and waits; a design is added and listed meanwhile.
    await s.projects.list();
    const added = join(s.folder, "Added.opendesign");
    await writeFile(added, design(5));
    await s.projects.list();
    release();
    // The renders, then both prunes.
    await thumbnails.settled();
    await s.projects.settled();
    const hash = sha256(new Uint8Array(await readFile(added)));
    expect(thumbnails.has(hash)).toBe(true);
    expect((await readdir(thumbnails.folder)).includes(`${hash}.png`)).toBe(true);
  });
});

describe("a file open in a tab, gone from the disk (#183)", () => {
  test("no rename and no copy takes its path: its next save would replace them", async () => {
    const open = new Set<string>();
    const s = await setUp({ isOpen: async (path) => open.has(path) });
    await s.projects.list();
    const lost = join(s.folder, "Lost.opendesign");
    const copy = join(s.folder, "Change copy.opendesign");
    open.add(lost).add(copy);
    const change = join(s.folder, "Change.opendesign");
    const renamed = await s.projects.rename(change, "Lost");
    expect(renamed.ok).toBe(false);
    expect(renamed.message).toContain("open in a tab");
    expect((await readdir(s.folder)).includes("Lost.opendesign")).toBe(false);
    expect(await s.projects.duplicate(change)).toMatchObject({
      ok: true,
      path: join(s.folder, "Change copy 2.opendesign"),
    });
  });
});

describe("a name Home accepts stays writable (#238)", () => {
  // 77 times 界 gives a file name of 242 UTF-8 bytes, which the file system takes.
  test.each(["界".repeat(77), "Short"])(
    "renamed to %s, a design opens, is edited, backed up, saved and opens again with its edit",
    async (name) => {
      const s = await setUp();
      await s.projects.list();
      const renamed = await s.projects.rename(join(s.folder, "Change.opendesign"), name);
      if (!renamed.ok) throw new Error(renamed.message);
      const path = join(s.folder, `${name}.opendesign`);
      expect(renamed.path).toBe(path);

      // What a tab does: reads the file, the human adds a page, the document is saved.
      const read = await readTextFile(path);
      if (!read.ok) throw new Error(read.message);
      const opened = openDocument(read.text);
      if (!opened.ok) throw new Error(opened.message);
      const session = createSession({ document: opened.document, sessionSuffix: "u" });
      const at = { author: { kind: "human" } as const, time: 0 };
      expect(session.execute("createPage", { name: "Added" }, at).ok).toBe(true);
      // Read as a design of an older schema: its first save backs it up first, as a tab does.
      const backup = await backupBeforeMigration(path, 11);
      expect(backup.ok).toBe(true);
      const saved = await writeFileAtomic(path, serializeDocument(session.document as Document));
      expect(saved).toEqual({ ok: true });

      const reopened = openDocument(await readFile(path, "utf8"));
      if (!reopened.ok) throw new Error(reopened.message);
      expect(getPages(reopened.document)).toHaveLength(3);
      // No temporary file left beside it: the one hidden file is the setup's own.
      expect((await readdir(s.folder)).filter((file) => file.startsWith("."))).toEqual([
        ".Wallet.opendesign.abc.tmp",
      ]);
      expect(await readFile(backup.backupPath ?? "", "utf8")).toBe(read.text);
    },
  );
});
