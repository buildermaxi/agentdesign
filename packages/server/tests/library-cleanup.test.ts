import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { assetHash, listAssetReferences, openDocument } from "@opendesign/core";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AssetUsage,
  type FileAccess,
  openAssetUsage,
  recordingAccess,
  USAGE_FILE,
} from "../src/asset-usage.ts";
import type { AtomicWriteOps, WriteResult } from "../src/atomic-write.ts";
import { type ImageLibrary, openImageLibrary } from "../src/image-library.ts";
import {
  createLibraryCleanup,
  fileVanished,
  type LibraryCleanup,
  LOST_RECORD,
  type WindowUse,
} from "../src/library-cleanup.ts";
import { designWith, image } from "./library-fixtures.ts";

let root: string;
let assets: string;
const settle: (() => Promise<void>)[] = [];

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "opendesign-cleanup-"));
  assets = join(root, "assets");
});
afterEach(async () => {
  await Promise.all(settle.splice(0).map((run) => run()));
  await fs.rm(root, { recursive: true, force: true });
});

type Setup = {
  library: ImageLibrary;
  usage: AssetUsage;
  cleanup: LibraryCleanup;
  window: WindowUse;
  hashes: { png: string; jpg: string; gif: string; webp: string };
};

/** A library holding four images, the record, and a window with no document open. */
async function setUp(): Promise<Setup> {
  const library = await openImageLibrary(assets, { warn: () => {} });
  const usage = await openAssetUsage(join(assets, USAGE_FILE), {
    libraryEmpty: true,
    warn: () => {},
  });
  settle.push(
    () => library.settled(),
    () => usage.settled(),
  );
  const names = { png: "image.png", jpg: "image.jpg", gif: "image.gif", webp: "image.webp" };
  const images = await Promise.all(Object.values(names).map((name) => image(name)));
  for (const added of await Promise.all(images.map(({ bytes }) => library.add(bytes)))) {
    expect(added.ok).toBe(true);
  }
  const [png, jpg, gif, webp] = images.map(({ hash }) => hash) as [string, string, string, string];
  const hashes = { png, jpg, gif, webp };
  const window: WindowUse = { documents: [], staged: [] };
  const cleanup = createLibraryCleanup({ library, usage, window: async () => window });
  return { library, usage, cleanup, window, hashes };
}

/** Writes `text` at `path` and records it, as the app does when it saves a file. */
async function save(usage: AssetUsage, path: string, text: string): Promise<void> {
  await fs.writeFile(path, text);
  await usage.record(path, text);
}

const held = (library: ImageLibrary) => [...library.entries().keys()].toSorted();

describe("deleting unused images", () => {
  test("an image used by a known file, as an Image or as a background, is never deleted; one used by none is", async () => {
    const { library, usage, cleanup, hashes } = await setUp();
    await save(usage, join(root, "a.opendesign"), designWith([hashes.png], [hashes.jpg]));
    const report = await cleanup.report();
    expect(report.known).toBe(true);
    expect(report.unused.toSorted()).toEqual([hashes.gif, hashes.webp].toSorted());
    const png = report.images.find((entry) => entry.hash === hashes.png);
    expect(png?.usedBy).toEqual([join(root, "a.opendesign")]);

    // Even when asked by name: the main process deletes only what is unused.
    const done = await cleanup.deleteUnused(Object.values(hashes), []);
    expect(held(library)).toEqual([hashes.png, hashes.jpg].toSorted());
    expect(done.message).toBe(
      "Deleted 2 images. 2 images kept: used or gone since the list was shown.",
    );
    expect(done.report.unused).toEqual([]);
    await expect(fs.stat(join(assets, hashes.gif))).rejects.toThrow();
    expect((await fs.stat(join(assets, hashes.png))).isFile()).toBe(true);
  });

  test("only the confirmed images go: one that became unused since is kept", async () => {
    const { library, usage, cleanup, hashes } = await setUp();
    const file = join(root, "a.opendesign");
    await save(usage, file, designWith([hashes.png, hashes.jpg]));
    const report = await cleanup.report();
    // The file stops using the PNG after the list was shown.
    await save(usage, file, designWith([hashes.jpg]));
    await cleanup.deleteUnused(report.unused, []);
    expect(held(library)).toEqual([hashes.png, hashes.jpg].toSorted());
  });

  test("the open document's images count as used, saved or not, and so do an agent's staged ones", async () => {
    const { library, usage, cleanup, window, hashes } = await setUp();
    const file = join(root, "open.opendesign");
    await save(usage, file, designWith([hashes.png]));
    window.documents = [{ path: file, text: designWith([hashes.png, hashes.jpg]) }];
    window.staged = [`asset://${hashes.gif}`];
    const report = await cleanup.report();
    expect(report.unused).toEqual([hashes.webp]);
    expect(
      report.images
        .filter((entry) => entry.inWindow)
        .map((entry) => entry.hash)
        .toSorted(),
    ).toEqual([hashes.png, hashes.jpg, hashes.gif].toSorted());
    await cleanup.deleteUnused(Object.values(hashes), []);
    expect(held(library)).toEqual([hashes.png, hashes.jpg, hashes.gif].toSorted());
  });

  test("the open document's file counts even when it vanished from disk: its next save writes it again", async () => {
    const { library, usage, cleanup, window, hashes } = await setUp();
    const file = join(root, "open.opendesign");
    await save(usage, file, designWith([hashes.png]));
    await fs.rm(file);
    window.documents = [{ path: file, text: null }];
    const report = await cleanup.report();
    expect(report.files).toEqual([{ path: file, vanished: false }]);
    await cleanup.deleteUnused(report.unused, [file]);
    expect(library.get(hashes.png)).toBeDefined();
    expect([...usage.files().keys()]).toEqual([file]);
  });

  test("a known file that vanished is shown as such, its images count as unused, and it is forgotten on confirmation", async () => {
    const { library, usage, cleanup, hashes } = await setUp();
    const kept = join(root, "kept.opendesign");
    const gone = join(root, "gone.opendesign");
    await save(usage, kept, designWith([hashes.png]));
    await save(usage, gone, designWith([hashes.png, hashes.jpg]));
    await fs.rm(gone);

    const report = await cleanup.report();
    expect(report.files).toEqual([
      { path: gone, vanished: true },
      { path: kept, vanished: false },
    ]);
    // The JPEG is used only by the vanished file: unused. The PNG is used by one that exists.
    expect(report.unused).toContain(hashes.jpg);
    expect(report.unused).not.toContain(hashes.png);
    // Shown, not forgotten yet: nothing changes until the cleanup is confirmed.
    expect([...usage.files().keys()].toSorted()).toEqual([gone, kept].toSorted());

    await cleanup.deleteUnused(report.unused, [gone]);
    expect(library.get(hashes.jpg)).toBeUndefined();
    expect(library.get(hashes.png)).toBeDefined();
    expect([...usage.files().keys()]).toEqual([kept]);
    // Forgotten on disk too, and a later merge does not bring it back.
    await usage.record(join(root, "other.opendesign"), designWith([]));
    await usage.settled();
    const onDisk = JSON.parse(await fs.readFile(join(assets, USAGE_FILE), "utf8"));
    expect(Object.keys(onDisk.files).toSorted()).toEqual(
      [kept, join(root, "other.opendesign")].toSorted(),
    );
  });

  test("a file the app cannot check is not vanished: its images stay used", async () => {
    const { usage, library, hashes } = await setUp();
    const file = join(root, "a.opendesign");
    await save(usage, file, designWith([hashes.png]));
    const cleanup = createLibraryCleanup({
      library,
      usage,
      window: async () => ({ documents: [], staged: [] }),
      vanished: async () => false,
    });
    expect((await cleanup.report()).unused).not.toContain(hashes.png);
    // `fileVanished` says vanished only when nothing is there.
    expect(await fileVanished(file)).toBe(false);
    expect(await fileVanished(join(root, "nothing.opendesign"))).toBe(true);
    expect(await fileVanished(join(file, "inside"))).toBe(true);
  });

  test("a file recorded by another instance since the list was shown counts at deletion", async () => {
    const { library, cleanup, hashes } = await setUp();
    const report = await cleanup.report();
    expect(report.unused).toContain(hashes.gif);
    const other = await openAssetUsage(join(assets, USAGE_FILE), {
      libraryEmpty: false,
      warn: () => {},
    });
    settle.push(() => other.settled());
    await save(other, join(root, "theirs.opendesign"), designWith([hashes.gif]));
    await other.settled();
    await cleanup.deleteUnused(report.unused, []);
    expect(library.get(hashes.gif)).toBeDefined();
  });

  test("with the usage record lost, nothing counts as unused and the cleanup is refused with the reason", async () => {
    const { library, cleanup, hashes } = await setUp();
    await fs.writeFile(join(assets, USAGE_FILE), "{ not json");
    // A new start of the app, with a library that holds images.
    const usage = await openAssetUsage(join(assets, USAGE_FILE), {
      libraryEmpty: false,
      warn: () => {},
    });
    settle.push(() => usage.settled());
    const lost = createLibraryCleanup({
      library,
      usage,
      window: async () => ({ documents: [], staged: [] }),
    });
    const report = await lost.report();
    expect(report.known).toBe(false);
    expect(report.unused).toEqual([]);
    const done = await lost.deleteUnused(Object.values(hashes), []);
    expect(done.message).toBe(LOST_RECORD);
    expect(held(library)).toEqual(Object.values(hashes).toSorted());
    void cleanup;
  });

  test("a record that went missing since the start counts as lost at deletion", async () => {
    const { library, cleanup, hashes } = await setUp();
    const report = await cleanup.report();
    expect(report.known).toBe(true);
    await fs.rm(join(assets, USAGE_FILE));
    const done = await cleanup.deleteUnused(report.unused, []);
    expect(done.message).toBe(LOST_RECORD);
    expect(done.report.known).toBe(false);
    expect(held(library)).toEqual(Object.values(hashes).toSorted());
  });
});

describe("emptying the library", () => {
  test("deletes the confirmed images, used or not, and keeps the record of who uses them", async () => {
    const { library, usage, cleanup, hashes } = await setUp();
    const file = join(root, "a.opendesign");
    await save(usage, file, designWith([hashes.png]));
    const done = await cleanup.empty([hashes.png, hashes.jpg]);
    expect(done.message).toBe("Deleted 2 images.");
    expect(held(library)).toEqual([hashes.gif, hashes.webp].toSorted());
    expect(usage.files().get(file)).toEqual([hashes.png]);
  });

  test("works with the record lost, and leaves it complete once nothing is left to lose", async () => {
    const { library, hashes } = await setUp();
    await fs.writeFile(join(assets, USAGE_FILE), "{ not json");
    const usage = await openAssetUsage(join(assets, USAGE_FILE), {
      libraryEmpty: false,
      warn: () => {},
    });
    settle.push(() => usage.settled());
    const cleanup = createLibraryCleanup({
      library,
      usage,
      window: async () => ({ documents: [], staged: [] }),
    });
    const done = await cleanup.empty(Object.values(hashes));
    expect(done.message).toBe("Deleted 4 images.");
    expect(library.entries().size).toBe(0);
    expect(done.report.known).toBe(true);
    // An image added after counts as unused when nothing uses it.
    const { bytes, hash } = await image("image.png");
    await library.add(bytes);
    expect((await cleanup.report()).unused).toEqual([hash]);
  });

  test("an image added after the list was shown is not deleted", async () => {
    const { library, cleanup, hashes } = await setUp();
    const report = await cleanup.report();
    const { bytes, hash } = await image("photo.png");
    await library.add(bytes);
    await cleanup.empty(report.images.map((entry) => entry.hash));
    expect(held(library)).toEqual([hash]);
    void hashes;
  });
});

describe("review of #159", () => {
  test("the open document's images count even after another instance saved its file without them", async () => {
    const { library, usage, cleanup, window, hashes } = await setUp();
    const file = join(root, "open.opendesign");
    const text = designWith([hashes.png]);
    await save(usage, file, text);
    window.documents = [{ path: file, text }];
    // The same file, open in another instance too, saved there without the PNG.
    const other = await openAssetUsage(join(assets, USAGE_FILE), {
      libraryEmpty: false,
      warn: () => {},
    });
    settle.push(() => other.settled());
    await save(other, file, designWith([]));
    await other.settled();
    await cleanup.deleteUnused([hashes.png], []);
    expect(library.get(hashes.png)).toBeDefined();
  });

  test("a file that vanished after the list was shown keeps its images: it was not confirmed", async () => {
    const { library, usage, cleanup, hashes } = await setUp();
    const report = await cleanup.report();
    expect(report.unused).toContain(hashes.gif);
    const other = await openAssetUsage(join(assets, USAGE_FILE), {
      libraryEmpty: false,
      warn: () => {},
    });
    settle.push(() => other.settled());
    const theirs = join(root, "theirs.opendesign");
    await save(other, theirs, designWith([hashes.gif]));
    await other.settled();
    await fs.rm(theirs);
    await cleanup.deleteUnused(report.unused, []);
    expect(library.get(hashes.gif)).toBeDefined();
    expect([...usage.files().keys()]).toContain(theirs);
  });

  test("the report reads the record again: lost since the start, it says so", async () => {
    const { cleanup } = await setUp();
    expect((await cleanup.report()).known).toBe(true);
    await fs.rm(join(assets, USAGE_FILE));
    const report = await cleanup.report();
    expect(report.known).toBe(false);
    expect(report.unused).toEqual([]);
  });

  test("a cleanup runs while the window is held: no save lands between the check and the deletion", async () => {
    const { library, usage, window, hashes } = await setUp();
    const events: string[] = [];
    const cleanup = createLibraryCleanup({
      library,
      usage,
      async window() {
        events.push("window");
        return window;
      },
      async hold(body) {
        events.push("hold");
        try {
          return await body();
        } finally {
          events.push(library.get(hashes.gif) === undefined ? "release, deleted" : "release");
        }
      },
    });
    await cleanup.deleteUnused([hashes.gif], []);
    await cleanup.empty([hashes.png]);
    expect(events).toEqual([
      "hold",
      "window",
      "release, deleted",
      "window",
      "hold",
      "release, deleted",
      "window",
    ]);
  });

  test("forgetting vanished files alone says so", async () => {
    const { usage, cleanup, hashes } = await setUp();
    const gone = join(root, "gone.opendesign");
    await save(usage, gone, designWith([]));
    await fs.rm(gone);
    const done = await cleanup.deleteUnused([], [gone]);
    expect(done.message).toBe("Deleted 0 images. Forgot 1 missing file.");
    void hashes;
  });

  test("a file recorded again while a cleanup runs is not forgotten", async () => {
    const { usage, hashes } = await setUp();
    const file = join(root, "back.opendesign");
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const running = usage.exclusive(async () => {
      entered.resolve();
      await gate.promise;
      return { value: null, forget: [file] };
    });
    // Recorded once the cleanup's step runs, not after a guessed delay.
    await entered.promise;
    const recording = usage.record(file, designWith([hashes.png]));
    gate.resolve();
    await running;
    await recording;
    await usage.settled();
    expect(usage.files().get(file)).toEqual([hashes.png]);
  });

  test("a file recorded again unchanged while a cleanup runs is not forgotten either (delta review)", async () => {
    const { usage, hashes } = await setUp();
    const file = join(root, "same.opendesign");
    await save(usage, file, designWith([hashes.png]));
    await usage.settled();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const running = usage.exclusive(async () => {
      entered.resolve();
      await gate.promise;
      return { value: null, forget: [file] };
    });
    await entered.promise;
    // The same images as recorded: nothing to write, yet the file was just read or saved.
    const recording = usage.record(file, designWith([hashes.png]));
    gate.resolve();
    await running;
    await recording;
    await usage.settled();
    expect(usage.files().get(file)).toEqual([hashes.png]);
  });
});

/** Another instance of the app on the same library: its own library, record and file access. */
async function otherInstance(options: { ops?: AtomicWriteOps; write?: FileAccess["writeFile"] }) {
  const library = await openImageLibrary(assets, { warn: () => {} });
  const told: { path: string; message: string }[] = [];
  const usage = await openAssetUsage(join(assets, USAGE_FILE), {
    libraryEmpty: false,
    warn: () => {},
    lost: (hashes) => library.lost(hashes),
    onLost: (path, message) => told.push({ path, message }),
    ...(options.ops === undefined ? {} : { ops: options.ops }),
  });
  settle.push(
    () => library.settled(),
    () => usage.settled(),
  );
  const write =
    options.write ??
    // Never throws, as `writeFileAtomic`.
    ((path: string, text: string): Promise<WriteResult> =>
      fs.writeFile(path, text).then(
        () => ({ ok: true }),
        (error: unknown) => ({ ok: false, message: String(error) }),
      ));
  const access = recordingAccess(
    {
      readFile: (path) =>
        fs.readFile(path, "utf8").then(
          (text) => ({ ok: true, text }),
          (error: unknown) => ({ ok: false, message: String(error) }),
        ),
      writeFile: write,
    },
    usage,
  );
  return { library, usage, access, told };
}

/** Record writes that fail while `fail` is set, counted, or wait for `gate` when given. */
function recordOps() {
  const state = {
    fail: false,
    failures: 0,
    gate: null as Promise<void> | null,
    entered: Promise.withResolvers<void>(),
  };
  const ops: AtomicWriteOps = {
    open: fs.open,
    rm: fs.rm,
    stat: fs.stat,
    rename: (async (from: string, to: string) => {
      if (state.gate !== null) {
        state.entered.resolve();
        await state.gate;
      }
      if (state.fail) {
        state.failures++;
        throw new Error("EIO");
      }
      return fs.rename(from, to);
    }) as AtomicWriteOps["rename"],
  };
  return { state, ops };
}

/** The images the record on disk gives each file. */
async function recordOnDisk(): Promise<Record<string, string[]>> {
  return JSON.parse(await fs.readFile(join(assets, USAGE_FILE), "utf8")).files;
}

const exists = (hash: string) =>
  fs.stat(join(assets, hash)).then(
    () => true,
    () => false,
  );

/** The images a design file on disk references, as reopened. */
async function referencedBy(file: string): Promise<string[]> {
  const opened = openDocument(await fs.readFile(file, "utf8"));
  if (!opened.ok) throw new Error("not a design");
  return listAssetReferences(opened.document).map((src) => assetHash(src) as string);
}

/** A design that references `hash` reopens with it: on disk, recorded, its bytes kept. */
async function expectKept(file: string, hash: string): Promise<void> {
  expect(await referencedBy(file)).toEqual([hash]);
  expect((await recordOnDisk())[file]).toEqual([hash]);
  expect(await exists(hash)).toBe(true);
}

describe("a cleanup and a save in two instances (#235)", () => {
  test("a save asked while another instance's cleanup holds the record is written, and says its image is missing", async () => {
    const a = await setUp();
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    let pause = false;
    // Paused inside the cleanup, once the record merged and before anything is deleted.
    const cleanup = createLibraryCleanup({
      library: a.library,
      usage: a.usage,
      async window() {
        if (pause) {
          entered.resolve();
          await gate.promise;
        }
        return a.window;
      },
    });
    const report = await cleanup.report();
    expect(report.unused).toContain(a.hashes.gif);
    const b = await otherInstance({});
    const file = join(root, "theirs.opendesign");

    pause = true;
    const deleting = cleanup.deleteUnused([a.hashes.gif], []);
    await entered.promise;
    const saving = b.access.writeFile(file, designWith([a.hashes.gif]));
    gate.resolve();
    expect((await deleting).message).toBe("Deleted 1 image.");
    expect((await saving).ok).toBe(true);
    await b.usage.settled();

    // Deleted while unused: the design is saved all the same, and the window is told.
    expect(await exists(a.hashes.gif)).toBe(false);
    expect(await referencedBy(file)).toEqual([a.hashes.gif]);
    expect((await recordOnDisk())[file]).toEqual([a.hashes.gif]);
    expect(b.told).toHaveLength(1);
    expect(b.told[0]?.path).toBe(file);
    expect(b.told[0]?.message).toContain("deleted from the image library");
    expect(b.library.get(a.hashes.gif)).toBeUndefined();
  });

  test("a cleanup while another instance writes a design keeps the images that design uses", async () => {
    const a = await setUp();
    const report = await a.cleanup.report();
    expect(report.unused).toContain(a.hashes.gif);
    const writing = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const b = await otherInstance({
      async write(path, text) {
        writing.resolve();
        await gate.promise;
        await fs.writeFile(path, text);
        return { ok: true };
      },
    });
    const file = join(root, "theirs.opendesign");
    const saving = b.access.writeFile(file, designWith([a.hashes.gif]));
    // The design is being written: the cleanup runs to its end meanwhile.
    await writing.promise;
    const done = await a.cleanup.deleteUnused([a.hashes.gif], []);
    expect(done.message).toBe(
      "Deleted 0 images. 1 image kept: used or gone since the list was shown.",
    );
    gate.resolve();
    expect((await saving).ok).toBe(true);
    await b.usage.settled();
    await expectKept(file, a.hashes.gif);
    expect(b.told).toEqual([]);
  });

  test("a design written whose record fails to follow keeps its images until the record is written", async () => {
    const a = await setUp();
    const { state, ops } = recordOps();
    const b = await otherInstance({
      ops,
      async write(path, text) {
        await fs.writeFile(path, text);
        // Written: the record that follows cannot be.
        state.fail = true;
        return { ok: true };
      },
    });
    const file = join(root, "theirs.opendesign");
    await save(b.usage, file, designWith([a.hashes.png]));
    await b.usage.settled();
    // The PNG is replaced by the GIF: the record must change after the write, and cannot.
    expect((await b.access.writeFile(file, designWith([a.hashes.gif]))).ok).toBe(true);
    await b.usage.settled();
    expect(state.failures).toBeGreaterThan(0);
    const report = await a.cleanup.report();
    expect(report.unused).not.toContain(a.hashes.gif);
    await a.cleanup.deleteUnused([a.hashes.gif], []);
    expect(await referencedBy(file)).toEqual([a.hashes.gif]);
    expect(await exists(a.hashes.gif)).toBe(true);

    state.fail = false;
    await b.usage.flush();
    await expectKept(file, a.hashes.gif);
  });

  test("a design that fails to be written leaves the record as it was", async () => {
    const a = await setUp();
    const b = await otherInstance({
      write: async () => ({ ok: false, message: "ENOSPC" }),
    });
    const file = join(root, "theirs.opendesign");
    const old = join(root, "old.opendesign");
    await save(b.usage, old, designWith([a.hashes.png]));
    expect((await b.access.writeFile(file, designWith([a.hashes.gif]))).ok).toBe(false);
    expect((await b.access.writeFile(old, designWith([a.hashes.jpg]))).ok).toBe(false);
    await b.usage.settled();
    expect(await recordOnDisk()).toEqual({ [old]: [a.hashes.png] });
    expect((await a.cleanup.report()).unused).toContain(a.hashes.gif);
  });

  test("a failed design write takes back only its own images: another instance's save of the path since stays", async () => {
    const a = await setUp();
    const gate = Promise.withResolvers<void>();
    const writing = Promise.withResolvers<void>();
    const b = await otherInstance({
      async write() {
        writing.resolve();
        await gate.promise;
        return { ok: false, message: "ENOSPC" };
      },
    });
    const c = await otherInstance({});
    const file = join(root, "both.opendesign");
    const saving = b.access.writeFile(file, designWith([a.hashes.gif]));
    await writing.promise;
    // Saved by another instance while the first one's write runs, then fails.
    expect((await c.access.writeFile(file, designWith([a.hashes.gif]))).ok).toBe(true);
    await c.usage.settled();
    gate.resolve();
    expect((await saving).ok).toBe(false);
    await b.usage.settled();
    await a.cleanup.deleteUnused([a.hashes.gif], []);
    await expectKept(file, a.hashes.gif);
  });

  test("a save whose images cannot be recorded first is refused, nothing written", async () => {
    const a = await setUp();
    const { state, ops } = recordOps();
    state.fail = true;
    const b = await otherInstance({ ops });
    const file = join(root, "theirs.opendesign");
    const saved = await b.access.writeFile(file, designWith([a.hashes.gif]));
    expect(saved.ok).toBe(false);
    await expect(fs.stat(file)).rejects.toThrow();
    // A design that uses no new image is written as before.
    expect((await b.access.writeFile(file, designWith([]))).ok).toBe(true);
  });

  test("a refused save forgets nothing of the path: another instance's save of it since stays", async () => {
    const a = await setUp();
    const { state, ops } = recordOps();
    state.fail = true;
    const b = await otherInstance({ ops });
    const c = await otherInstance({});
    const file = join(root, "both.opendesign");
    expect((await b.access.writeFile(file, designWith([a.hashes.gif]))).ok).toBe(false);
    expect((await c.access.writeFile(file, designWith([a.hashes.gif]))).ok).toBe(true);
    await c.usage.settled();
    // The first instance writes its record again, merged with the disk.
    state.fail = false;
    await b.usage.record(join(root, "other.opendesign"), designWith([]));
    await b.usage.settled();
    await a.cleanup.deleteUnused([a.hashes.gif], []);
    await expectKept(file, a.hashes.gif);
  });

  test("a save right after one not recorded yet does not trust the record on disk", async () => {
    const a = await setUp();
    const { state, ops } = recordOps();
    const b = await otherInstance({ ops });
    const file = join(root, "theirs.opendesign");
    expect((await b.access.writeFile(file, designWith([a.hashes.gif]))).ok).toBe(true);
    await b.usage.settled();
    // The GIF is removed, and its record write held up; then it comes back.
    const releasing = Promise.withResolvers<void>();
    state.gate = releasing.promise;
    expect((await b.access.writeFile(file, designWith([]))).ok).toBe(true);
    await state.entered.promise;
    const back = b.access.writeFile(file, designWith([a.hashes.gif]));
    // The held write lands; every record write after it fails.
    state.fail = false;
    state.gate = null;
    releasing.resolve();
    expect((await back).ok).toBe(true);
    state.fail = true;
    await b.usage.settled();
    await a.cleanup.deleteUnused([a.hashes.gif], []);
    expect(await referencedBy(file)).toEqual([a.hashes.gif]);
    expect(await exists(a.hashes.gif)).toBe(true);
  });

  test("a failed save to a folder gone since keeps the file's earlier images (delta review)", async () => {
    const a = await setUp();
    const b = await otherInstance({});
    const folder = join(root, "drive");
    await fs.mkdir(folder);
    const file = join(folder, "away.opendesign");
    expect((await b.access.writeFile(file, designWith([a.hashes.png]))).ok).toBe(true);
    await b.usage.settled();
    // The drive is unplugged: the save that adds an image fails, the file reads as missing.
    await fs.rename(folder, join(root, "elsewhere"));
    expect((await b.access.writeFile(file, designWith([a.hashes.png, a.hashes.gif]))).ok).toBe(
      false,
    );
    await b.usage.settled();
    expect((await recordOnDisk())[file]).toEqual([a.hashes.png]);
    await a.cleanup.deleteUnused([a.hashes.png], []);
    expect(await exists(a.hashes.png)).toBe(true);
  });

  test("a record that cannot be written refuses no save whose images it already holds (delta review)", async () => {
    const a = await setUp();
    const { state, ops } = recordOps();
    const b = await otherInstance({ ops });
    const file = join(root, "theirs.opendesign");
    expect((await b.access.writeFile(file, designWith([a.hashes.gif]))).ok).toBe(true);
    await b.usage.settled();
    state.fail = true;
    await b.usage.record(join(root, "other.opendesign"), designWith([]));
    for (let attempt = 0; attempt < 3; attempt++) {
      // oxlint-disable-next-line no-await-in-loop -- one save after the other, as the app does
      expect((await b.access.writeFile(file, designWith([a.hashes.gif]))).ok).toBe(true);
      // oxlint-disable-next-line no-await-in-loop -- the record write each save starts
      await b.usage.settled();
    }
    expect(state.failures).toBeGreaterThan(0);
  });
});
