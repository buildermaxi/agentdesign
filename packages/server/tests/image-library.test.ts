import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { MAX_IMAGE_BYTES, sha256 } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AtomicWriteOps } from "../src/atomic-write.ts";
import { type ImageLibrary, INDEX_FILE, openImageLibrary as open } from "../src/image-library.ts";

const IMAGES = join(import.meta.dir, "../../core/tests/fixtures/images");
const NODE_OPS: AtomicWriteOps = { open: fs.open, rename: fs.rename, rm: fs.rm, stat: fs.stat };

let folder: string;
const opened: ImageLibrary[] = [];
beforeEach(async () => {
  folder = join(await fs.mkdtemp(join(tmpdir(), "opendesign-library-")), "assets");
});
afterEach(async () => {
  await Promise.all(opened.splice(0).map((library) => library.settled()));
  await fs.rm(join(folder, ".."), { recursive: true, force: true });
});

async function openImageLibrary(...args: Parameters<typeof open>): Promise<ImageLibrary> {
  const library = await open(...args);
  opened.push(library);
  return library;
}

async function fixture(name: string): Promise<Uint8Array> {
  return new Uint8Array(await fs.readFile(join(IMAGES, name)));
}

async function readIndex(): Promise<{ version: number; images: Record<string, unknown> }> {
  return JSON.parse(await fs.readFile(join(folder, INDEX_FILE), "utf8"));
}

describe("the image library", () => {
  test("stores an image under the SHA-256 of its bytes, and indexes it", async () => {
    const library = await openImageLibrary(folder);
    const png = await fixture("image.png");
    const hash = sha256(png);
    expect(await library.add(png)).toEqual({
      ok: true,
      src: `asset://${hash}`,
      type: "image/png",
      width: 5,
      height: 3,
      bytes: png.byteLength,
    });
    expect(Buffer.from(await fs.readFile(join(folder, hash))).equals(png)).toBe(true);
    await library.settled();
    const index = await readIndex();
    expect(index.version).toBe(1);
    expect(index.images[hash]).toMatchObject({
      type: "image/png",
      bytes: png.byteLength,
      width: 5,
      height: 3,
      added: expect.any(String),
    });
    expect(library.get(hash)).toEqual(index.images[hash] as never);
    expect(library.get(hash.toUpperCase())).toBeUndefined();
  });

  test("the same bytes added twice are stored once, with their first date", async () => {
    const library = await openImageLibrary(folder);
    const png = await fixture("image.png");
    const first = await library.add(png);
    await library.settled();
    const before = await readIndex();
    const [again, together] = await Promise.all([library.add(png), library.add(png.slice())]);
    expect(again).toEqual(first);
    expect(together).toEqual(first);
    await library.settled();
    expect(await readIndex()).toEqual(before);
    expect((await fs.readdir(folder)).toSorted()).toEqual([INDEX_FILE, sha256(png)].toSorted());
  });

  test.each([
    ["image.png", "image/png"],
    ["image.jpg", "image/jpeg"],
    ["image.webp", "image/webp"],
    ["image.avif", "image/avif"],
    ["image.gif", "image/gif"],
  ])("detects %s as %s from its content", async (name, type) => {
    const library = await openImageLibrary(folder);
    expect(await library.add(await fixture(name))).toMatchObject({ ok: true, type });
  });

  test("a text file named like an image is refused, and nothing is stored", async () => {
    const library = await openImageLibrary(folder);
    const text = new TextEncoder().encode("I am photo.png, honestly.\n");
    expect(await library.add(text)).toMatchObject({ ok: false, reason: "unsupported-type" });
    expect(await fs.readdir(folder)).toEqual([INDEX_FILE]);
  });

  test("an image over the size limit is refused before anything is written", async () => {
    const library = await openImageLibrary(folder);
    const png = await fixture("image.png");
    const big = new Uint8Array(MAX_IMAGE_BYTES + 1);
    big.set(png);
    expect(await library.add(big)).toMatchObject({ ok: false, reason: "too-large" });
    expect(await library.add(png, 50)).toMatchObject({ ok: false, reason: "too-large" });
    expect(await fs.readdir(folder)).toEqual([INDEX_FILE]);
  });

  test("an image over the pixel limit is refused from its header", async () => {
    const library = await openImageLibrary(folder);
    const png = await fixture("image.png");
    const view = new DataView(png.buffer, png.byteOffset);
    view.setUint32(16, 20_000);
    view.setUint32(20, 10_000);
    expect(await library.add(png)).toMatchObject({ ok: false, reason: "too-many-pixels" });
    expect(await fs.readdir(folder)).toEqual([INDEX_FILE]);
  });

  test("an interrupted write leaves no partial file, and the image can be added again", async () => {
    const failing: AtomicWriteOps = {
      ...NODE_OPS,
      open: (async (file: string, flags: string, mode?: number) => {
        const handle = await fs.open(file, flags, mode);
        if (flags !== "wx") return handle;
        return Object.assign(Object.create(handle) as fs.FileHandle, {
          writeFile: async () => {
            await handle.writeFile("partial");
            throw new Error("ENOSPC: no space left on device");
          },
          close: () => handle.close(),
        });
      }) as AtomicWriteOps["open"],
    };
    const png = await fixture("image.png");
    const broken = await openImageLibrary(folder, { ops: failing, warn: () => {} });
    expect(await broken.add(png)).toMatchObject({
      ok: false,
      reason: "storage-failed",
      message: expect.stringContaining("ENOSPC"),
    });
    expect(broken.get(sha256(png))).toBeUndefined();
    expect(await fs.readdir(folder)).toEqual([]);

    const library = await openImageLibrary(folder);
    expect(await library.add(png)).toMatchObject({ ok: true });
  });

  test("adding an image again repairs its file if it was damaged", async () => {
    const first = await openImageLibrary(folder);
    const png = await fixture("image.png");
    await first.add(png);
    // The index holds the image: the damage keeps its size, so opening trusts the entry.
    await first.settled();
    const file = join(folder, sha256(png));
    const damaged = png.slice();
    const last = damaged.length - 1;
    damaged[last] = (damaged[last] as number) ^ 0xff;
    await fs.writeFile(file, damaged);
    const library = await openImageLibrary(folder);
    expect(await library.add(png)).toMatchObject({ ok: true, src: `asset://${sha256(png)}` });
    expect(Buffer.from(await fs.readFile(file)).equals(png)).toBe(true);
  });

  test("a damaged file is not read back as the image, though its entry is kept", async () => {
    const first = await openImageLibrary(folder);
    const png = await fixture("image.png");
    await first.add(png);
    await first.settled();
    const hash = sha256(png);
    expect(Buffer.from((await first.read(hash)) ?? []).equals(png)).toBe(true);
    const damaged = png.slice();
    damaged[0] = (damaged[0] as number) ^ 0xff;
    await fs.writeFile(join(folder, hash), damaged);
    const library = await openImageLibrary(folder);
    expect(library.get(hash)).toBeDefined();
    expect(await library.read(hash)).toBeNull();
    expect(await library.read("f".repeat(64))).toBeNull();
  });

  test("settled waits for the images being added and their index write", async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const ops: AtomicWriteOps = {
      ...NODE_OPS,
      rename: (async (from: string, to: string) => {
        if (!to.endsWith(INDEX_FILE)) await held;
        return fs.rename(from, to);
      }) as AtomicWriteOps["rename"],
    };
    const library = await openImageLibrary(folder, { ops });
    const png = await fixture("image.png");
    const adding = library.add(png);
    const settled = library.settled();
    release();
    await settled;
    expect(Object.keys((await readIndex()).images)).toEqual([sha256(png)]);
    await adding;
  });

  test("temporary files left by a crash are removed on open, not one another process writes", async () => {
    await fs.mkdir(folder, { recursive: true });
    const leftover = `.${"ab".repeat(32)}.0123456789ab.tmp`;
    await fs.writeFile(join(folder, leftover), "partial");
    const yesterday = new Date(Date.now() - 24 * 60 * 60_000);
    await fs.utimes(join(folder, leftover), yesterday, yesterday);
    const writing = `.opendesign-${"cd".repeat(12)}.tmp`;
    await fs.writeFile(join(folder, writing), "partial");
    await openImageLibrary(folder);
    const names = await fs.readdir(folder);
    expect(names).not.toContain(leftover);
    expect(names).toContain(writing);
  });

  test("an image another process added since is read, then known", async () => {
    const mine = await openImageLibrary(folder);
    const theirs = await openImageLibrary(folder);
    const bytes = await fixture("image.png");
    const added = await theirs.add(bytes);
    if (!added.ok) throw new Error(added.message);
    const hash = sha256(bytes);
    expect(mine.get(hash)).toBeUndefined();
    expect(await mine.read(hash)).toEqual(bytes);
    expect(mine.get(hash)).toMatchObject({ width: added.width, height: added.height });
  });

  test("a lost or corrupt index is rebuilt from the folder", async () => {
    const first = await openImageLibrary(folder);
    const added = await Promise.all(
      ["image.png", "image.jpg", "image.avif"].map(async (name) => first.add(await fixture(name))),
    );
    await first.settled();
    const index = await readIndex();

    for (const damage of [
      () => fs.rm(join(folder, INDEX_FILE)),
      () => fs.writeFile(join(folder, INDEX_FILE), "{ not json"),
      () => fs.writeFile(join(folder, INDEX_FILE), JSON.stringify({ version: 1, images: {} })),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each damage is checked on its own
      await damage();
      // oxlint-disable-next-line no-await-in-loop -- each damage is checked on its own
      const library = await openImageLibrary(folder);
      // oxlint-disable-next-line no-await-in-loop -- each damage is checked on its own
      await library.settled();
      // oxlint-disable-next-line no-await-in-loop -- each damage is checked on its own
      const rebuilt = await readIndex();
      expect(Object.keys(rebuilt.images).toSorted()).toEqual(Object.keys(index.images).toSorted());
      for (const image of added) {
        if (!image.ok) throw new Error("not added");
        const hash = image.src.slice("asset://".length);
        expect(rebuilt.images[hash]).toMatchObject({
          type: image.type,
          width: image.width,
          height: image.height,
          bytes: image.bytes,
        });
      }
    }
  });

  test("the index drops an entry whose file is gone, and skips a file that is not its hash", async () => {
    const first = await openImageLibrary(folder);
    const png = await first.add(await fixture("image.png"));
    const gif = await first.add(await fixture("image.gif"));
    await first.settled();
    if (!png.ok || !gif.ok) throw new Error("not added");
    await fs.rm(join(folder, png.src.slice("asset://".length)));
    // Bytes that are not the SHA-256 of their name.
    await fs.writeFile(join(folder, "0".repeat(64)), await fixture("image.jpg"));
    const library = await openImageLibrary(folder);
    await library.settled();
    expect([...library.entries().keys()]).toEqual([gif.src.slice("asset://".length)]);
    expect(Object.keys((await readIndex()).images)).toEqual([gif.src.slice("asset://".length)]);
  });

  test("removes images, files and index entries, and keeps those it is not asked for (#71)", async () => {
    const library = await openImageLibrary(folder);
    const png = await library.add(await fixture("image.png"));
    const gif = await library.add(await fixture("image.gif"));
    if (!png.ok || !gif.ok) throw new Error("not added");
    const pngHash = png.src.slice("asset://".length);
    const gifHash = gif.src.slice("asset://".length);
    const removed = await library.remove([pngHash, "f".repeat(64), "not a hash"]);
    expect(removed).toEqual({ removed: [pngHash], failed: [] });
    expect(library.get(pngHash)).toBeUndefined();
    expect(await library.read(pngHash)).toBe(null);
    await expect(fs.stat(join(folder, pngHash))).rejects.toThrow();
    await library.settled();
    expect(Object.keys((await readIndex()).images)).toEqual([gifHash]);
    // A new start agrees.
    const again = await openImageLibrary(folder);
    expect([...again.entries().keys()]).toEqual([gifHash]);
  });

  test("an add of an image being removed waits for the removal, then keeps it (review of #159)", async () => {
    const library = await openImageLibrary(folder);
    const bytes = await fixture("image.png");
    const first = await library.add(bytes);
    if (!first.ok) throw new Error("not added");
    const hash = first.src.slice("asset://".length);
    const removing = library.remove([hash]);
    const adding = library.add(bytes);
    expect((await adding).ok).toBe(true);
    await removing;
    await library.settled();
    expect(library.get(hash)).toBeDefined();
    expect(await library.read(hash)).not.toBe(null);
  });
});
