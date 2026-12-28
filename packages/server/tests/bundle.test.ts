import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MAX_IMAGE_BYTES, sha256 } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";
import { createFileAtomic } from "../src/atomic-write.ts";
import {
  BUNDLE_DESIGN,
  bundlePathFor,
  designPathFor,
  bundleTarget,
  exportBundle,
  openBundle,
  type OpenBundleOptions,
} from "../src/bundle.ts";
import { type ImageLibrary, openImageLibrary } from "../src/image-library.ts";
import { openZip, writeZip, type ZipSource } from "../src/zip.ts";
import { designWith, image } from "./library-fixtures.ts";

let root: string;
const libraries: ImageLibrary[] = [];

beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "opendesign-bundle-"));
});
afterEach(async () => {
  await Promise.all(libraries.splice(0).map((library) => library.settled()));
  await fs.rm(root, { recursive: true, force: true });
});

async function libraryAt(name: string): Promise<ImageLibrary> {
  const opened = await openImageLibrary(join(root, name), { warn: () => {} });
  libraries.push(opened);
  return opened;
}

/** Options that create files for real and never expect to be asked for a destination. */
function options(into: ImageLibrary, asked: string[] = []): OpenBundleOptions {
  return {
    library: into,
    createFile: (path, text) => createFileAtomic(path, text),
    async chooseDestination(suggested) {
      asked.push(suggested);
      return null;
    },
  };
}

/** Everything under `folder`, relative, sorted: what a refused bundle must not have changed. */
async function tree(folder: string): Promise<string[]> {
  const entries = await fs.readdir(folder, { recursive: true });
  return entries.map(String).toSorted();
}

/** A zip of `entries` (name → bytes), written as a bundle would be. */
async function zipOf(path: string, entries: [string, Uint8Array, boolean?][]): Promise<string> {
  const sources: ZipSource[] = entries.map(([name, bytes, deflate]) => ({
    name,
    deflate: deflate === true,
    bytes: async () => bytes,
  }));
  expect(await writeZip(path, sources)).toEqual({ ok: true });
  return path;
}

const text = (value: string) => new TextEncoder().encode(value);

describe("exporting and opening a bundle", () => {
  test("a bundle exported on one data folder opens on an empty one as the same design, with no network", async () => {
    const png = await image("image.png");
    const jpg = await image("image.jpg");
    const here = await libraryAt("here");
    await here.add(png.bytes);
    await here.add(jpg.bytes);
    const unrelated = await image("image.gif");
    await here.add(unrelated.bytes);
    const design = designWith([png.hash], [jpg.hash]);
    const designPath = join(root, "work", "Poster.opendesign");
    await fs.mkdir(join(root, "work"));
    await fs.writeFile(designPath, design);

    const bundle = bundlePathFor(designPath);
    expect(bundle).toBe(join(root, "work", "Poster.opendesign.zip"));
    expect(await exportBundle(design, here, bundleTarget(bundle))).toEqual({
      ok: true,
      path: bundle,
      images: 2,
      missing: [],
    });

    // The bundle holds the design and only the images it uses.
    const zip = await openZip(bundle, { maxFileBytes: 1e9, maxEntries: 10, maxTotalBytes: 1e9 });
    if (!zip.ok) throw new Error(zip.message);
    expect(zip.zip.entries.map((entry) => entry.name)).toEqual([
      BUNDLE_DESIGN,
      ...[`images/${png.hash}`, `images/${jpg.hash}`].toSorted(),
    ]);
    await zip.zip.close();

    // Elsewhere: an empty library, the bundle alone in its folder. `fetch` fails if anything asks.
    const there = await libraryAt("there");
    await fs.mkdir(join(root, "elsewhere"));
    const moved = join(root, "elsewhere", "Poster.opendesign.zip");
    await fs.copyFile(bundle, moved);
    const realFetch = globalThis.fetch;
    const offline: typeof fetch = Object.assign(
      async (): Promise<Response> => {
        throw new Error("the network is off");
      },
      { preconnect: realFetch.preconnect },
    );
    globalThis.fetch = offline;
    let opened;
    try {
      opened = await openBundle(moved, options(there));
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(opened).toEqual({ ok: true, path: join(root, "elsewhere", "Poster.opendesign") });
    expect(await fs.readFile(join(root, "elsewhere", "Poster.opendesign"), "utf8")).toBe(design);
    expect([...there.entries().keys()].toSorted()).toEqual([png.hash, jpg.hash].toSorted());
    expect(sha256((await there.read(png.hash)) as Uint8Array)).toBe(png.hash);
    expect(sha256((await there.read(jpg.hash)) as Uint8Array)).toBe(jpg.hash);
  });

  test("an image the library does not hold is left out of the bundle and listed", async () => {
    const png = await image("image.png");
    const here = await libraryAt("here");
    const design = designWith([png.hash, "a".repeat(64)]);
    await here.add(png.bytes);
    const bundle = join(root, "out.opendesign.zip");
    expect(await exportBundle(design, here, bundleTarget(bundle))).toEqual({
      ok: true,
      path: bundle,
      images: 1,
      missing: ["a".repeat(64)],
    });
    // It still opens: the design shows that image as missing, as it did before.
    const there = await libraryAt("there");
    const opened = await openBundle(bundle, options(there));
    expect(opened.ok).toBe(true);
    expect([...there.entries().keys()]).toEqual([png.hash]);
  });

  test("an existing destination is never overwritten: the human picks another, or nothing is extracted", async () => {
    const png = await image("image.png");
    const here = await libraryAt("here");
    await here.add(png.bytes);
    const design = designWith([png.hash]);
    const bundle = join(root, "Poster.opendesign.zip");
    await exportBundle(design, here, bundleTarget(bundle));
    const existing = join(root, "Poster.opendesign");
    await fs.writeFile(existing, "mine");

    const asked: string[] = [];
    const canceled = await openBundle(bundle, options(await libraryAt("there"), asked));
    expect(canceled).toMatchObject({ ok: false, reason: "canceled" });
    expect(asked).toEqual([existing]);
    expect(await fs.readFile(existing, "utf8")).toBe("mine");

    // A destination picked that exists too is refused again; then a free one is used.
    const picks = [existing, join(root, "Poster copy.opendesign")];
    const opened = await openBundle(bundle, {
      library: await libraryAt("third"),
      createFile: (path, value) => createFileAtomic(path, value),
      chooseDestination: async () => picks.shift() ?? null,
    });
    expect(opened).toEqual({ ok: true, path: join(root, "Poster copy.opendesign") });
    expect(await fs.readFile(existing, "utf8")).toBe("mine");
    expect(await fs.readFile(join(root, "Poster copy.opendesign"), "utf8")).toBe(design);
  });

  test("a name given without .zip is completed, and never replaces a file no one confirmed (review of #159)", async () => {
    const png = await image("image.png");
    const here = await libraryAt("here");
    await here.add(png.bytes);
    const design = designWith([png.hash]);
    const existing = join(root, "Poster.opendesign.zip");
    await fs.writeFile(existing, "mine");
    const exported = await exportBundle(design, here, bundleTarget(join(root, "Poster")));
    expect(exported).toMatchObject({ ok: false });
    expect(await fs.readFile(existing, "utf8")).toBe("mine");
    // Free, the completed name is written.
    expect(await exportBundle(design, here, bundleTarget(join(root, "Other")))).toMatchObject({
      ok: true,
      path: join(root, "Other.opendesign.zip"),
    });
    // Picked as such in the dialog, which asked, an existing bundle is replaced.
    expect(await exportBundle(design, here, bundleTarget(existing))).toMatchObject({
      ok: true,
      path: existing,
    });
  });

  test("export refuses what opening would refuse: the bundle's limits (review of #159)", async () => {
    const png = await image("image.png");
    const jpg = await image("image.jpg");
    const here = await libraryAt("here");
    await here.add(png.bytes);
    await here.add(jpg.bytes);
    const design = designWith([png.hash, jpg.hash]);
    const path = join(root, "limited.opendesign.zip");
    const bytes = new TextEncoder().encode(design).byteLength;
    const total = bytes + png.bytes.byteLength + jpg.bytes.byteLength;
    const limits = { maxFileBytes: 1e9, maxEntries: 3, maxTotalBytes: 1e9, maxDesignBytes: 1e9 };
    expect(
      await exportBundle(design, here, bundleTarget(path), {
        ...limits,
        maxDesignBytes: bytes - 1,
      }),
    ).toMatchObject({ ok: false });
    expect(
      await exportBundle(design, here, bundleTarget(path), { ...limits, maxEntries: 2 }),
    ).toMatchObject({
      ok: false,
    });
    expect(
      await exportBundle(design, here, bundleTarget(path), { ...limits, maxTotalBytes: total - 1 }),
    ).toMatchObject({ ok: false });
    // The images are stored as they are: the file holds at least their bytes.
    const stored = png.bytes.byteLength + jpg.bytes.byteLength;
    expect(
      await exportBundle(design, here, bundleTarget(path), { ...limits, maxFileBytes: stored }),
    ).toMatchObject({ ok: false });
    await expect(fs.stat(path)).rejects.toThrow();
    expect(await exportBundle(design, here, bundleTarget(path), limits)).toMatchObject({
      ok: true,
    });
  });

  test("the design goes next to the bundle, named after it", () => {
    expect(designPathFor("/a/b/Poster.opendesign.zip")).toBe("/a/b/Poster.opendesign");
    expect(designPathFor("/a/b/Poster.ZIP")).toBe("/a/b/Poster.opendesign");
    expect(designPathFor("/a/b/.opendesign.zip")).toBe("/a/b/Untitled.opendesign");
  });
});

/** Opens `bundle` into an empty library: the failure, and what changed under `root`. */
async function refused(bundle: string) {
  const into = await libraryAt("there");
  const before = await tree(root);
  const result = await openBundle(bundle, options(into));
  await into.settled();
  expect(await tree(root)).toEqual(before);
  expect(into.entries().size).toBe(0);
  return result;
}

describe("a hostile bundle is refused with a reason, and writes nothing", () => {
  test("an image whose bytes do not match the hash its name claims", async () => {
    const png = await image("image.png");
    const jpg = await image("image.jpg");
    const bundle = await zipOf(join(root, "lie.opendesign.zip"), [
      [BUNDLE_DESIGN, text(designWith([png.hash])), true],
      [`images/${png.hash}`, jpg.bytes],
    ]);
    expect(await refused(bundle)).toMatchObject({ ok: false, reason: "invalid-image" });
  });

  test("a valid image after one that lies: nothing is kept, the first included", async () => {
    const png = await image("image.png");
    const jpg = await image("image.jpg");
    const bundle = await zipOf(join(root, "late-lie.opendesign.zip"), [
      [BUNDLE_DESIGN, text(designWith([png.hash, jpg.hash])), true],
      [`images/${png.hash}`, png.bytes],
      [`images/${jpg.hash}`, png.bytes],
    ]);
    expect(await refused(bundle)).toMatchObject({ ok: false, reason: "invalid-image" });
  });

  test("a path that leaves the bundle, absolute or with `..`", async () => {
    const design = text(designWith([]));
    for (const name of [
      "../escape.opendesign",
      "/etc/evil",
      "images/../../evil",
      "images\\..\\x",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one bundle after the other
      const bundle = await zipOf(join(root, "traversal.opendesign.zip"), [
        [BUNDLE_DESIGN, design, true],
        [name, text("x")],
      ]);
      // oxlint-disable-next-line no-await-in-loop -- one bundle after the other
      const result = await refused(bundle);
      expect(result).toMatchObject({ ok: false, reason: "invalid-bundle" });
      // oxlint-disable-next-line no-await-in-loop -- one bundle after the other
      await fs.rm(bundle);
    }
  });

  test("a non-image named as one", async () => {
    const fake = text("<svg xmlns='http://www.w3.org/2000/svg'/>");
    const hash = sha256(fake);
    const bundle = await zipOf(join(root, "fake.opendesign.zip"), [
      [BUNDLE_DESIGN, text(designWith([hash])), true],
      [`images/${hash}`, fake],
    ]);
    expect(await refused(bundle)).toMatchObject({ ok: false, reason: "invalid-image" });
  });

  test("a huge entry, by its declared size or by what it inflates to", async () => {
    const zeros = new Uint8Array(MAX_IMAGE_BYTES + 1);
    const hash = sha256(zeros);
    // A deflated image past the library's limit: refused from its declared size, never inflated.
    const declared = await zipOf(join(root, "huge.opendesign.zip"), [
      [BUNDLE_DESIGN, text(designWith([hash])), true],
      [`images/${hash}`, zeros, true],
    ]);
    expect(await refused(declared)).toMatchObject({ ok: false, reason: "too-large" });
    await fs.rm(declared);

    // A bomb: an entry that claims 100 kB, as small as its compressed bytes allow, and inflates
    // to 32 MB.
    const bomb = join(root, "bomb.opendesign.zip");
    await zipOf(bomb, [[BUNDLE_DESIGN, text(designWith([])), true]]);
    const bytes = new Uint8Array(await fs.readFile(bomb));
    const payload = deflateRawSync(new Uint8Array(32 * 1024 * 1024));
    const forged = forgeDesign(bytes, payload, 100_000);
    await fs.writeFile(bomb, forged);
    expect(await refused(bomb)).toMatchObject({ ok: false, reason: "invalid-bundle" });
  }, 60_000);

  test("an image the design does not use, or no design at all", async () => {
    const png = await image("image.png");
    const extra = await zipOf(join(root, "extra.opendesign.zip"), [
      [BUNDLE_DESIGN, text(designWith([])), true],
      [`images/${png.hash}`, png.bytes],
    ]);
    expect(await refused(extra)).toMatchObject({ ok: false, reason: "invalid-bundle" });
    await fs.rm(extra);
    const empty = await zipOf(join(root, "empty.opendesign.zip"), [
      [`images/${png.hash}`, png.bytes],
    ]);
    expect(await refused(empty)).toMatchObject({ ok: false, reason: "invalid-bundle" });
  });

  test("a design that is not one, or not a zip at all", async () => {
    const bad = await zipOf(join(root, "bad.opendesign.zip"), [[BUNDLE_DESIGN, text("{}"), true]]);
    expect(await refused(bad)).toMatchObject({ ok: false, reason: "invalid-document" });
    await fs.rm(bad);
    const notZip = join(root, "not.opendesign.zip");
    await fs.writeFile(notZip, "hello, this is no zip file at all");
    expect(await refused(notZip)).toMatchObject({ ok: false, reason: "invalid-bundle" });
  });
});

/**
 * `zip` (one deflated entry, as `writeZip` writes it) with that entry's data replaced by
 * `payload`, its declared size set to `size`: a bomb whose headers agree with each other.
 */
function forgeDesign(zip: Uint8Array, payload: Uint8Array, size: number): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const nameLength = view.getUint16(26, true);
  const dataStart = 30 + nameLength;
  const oldSize = view.getUint32(18, true);
  const central = zip.subarray(dataStart + oldSize);
  const out = new Uint8Array(dataStart + payload.byteLength + central.byteLength);
  out.set(zip.subarray(0, dataStart), 0);
  out.set(payload, dataStart);
  out.set(central, dataStart + payload.byteLength);
  const outView = new DataView(out.buffer);
  outView.setUint32(18, payload.byteLength, true);
  outView.setUint32(22, size, true);
  const centralStart = dataStart + payload.byteLength;
  outView.setUint32(centralStart + 20, payload.byteLength, true);
  outView.setUint32(centralStart + 24, size, true);
  // The end record: the central directory moved.
  const end = out.byteLength - 22;
  outView.setUint32(end + 16, centralStart, true);
  return out;
}
