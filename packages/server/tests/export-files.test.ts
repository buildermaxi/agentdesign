import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createExportFiles } from "../src/export-files.ts";
import { serveFolder, type ServedFolder } from "../src/folder.ts";

const BYTES = new Uint8Array([0, 255, 128, 13, 10]);

let base: string;
let root: string;
let folder: ServedFolder;
beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-export-")));
  root = join(base, "designs");
  await fs.mkdir(root);
  const served = await serveFolder(root);
  if (!served.ok) throw new Error(served.message);
  folder = served.folder;
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

/** Everything under `base`, folders too. */
const everything = async () => (await fs.readdir(base, { recursive: true })).toSorted();
const bytesOf = async (path: string) => new Uint8Array(await fs.readFile(path));

/** As `exportToFile` asks: the place first, then the bytes. */
async function put(path: string, overwrite = false) {
  const files = createExportFiles(folder);
  const placed = await files.place(path, overwrite);
  return placed.ok ? files.write(placed.path, BYTES, overwrite) : placed;
}

test("a file is written byte for byte, its folders created", async () => {
  const path = join(root, "out", "deep", "a.png");
  expect(await put(path)).toEqual({ ok: true });
  expect(await bytesOf(path)).toEqual(BYTES);
  expect(await fs.readdir(join(root, "out", "deep"))).toEqual(["a.png"]);
});

describe("a file that is there", () => {
  test("is kept, and the refusal says how to replace it", async () => {
    const path = join(root, "a.png");
    await fs.writeFile(path, "theirs");
    const refused = await put(path);
    expect(refused).toMatchObject({ ok: false, reason: "already-exists" });
    expect(!refused.ok && refused.message).toContain("`overwrite: true`");
    expect(await fs.readFile(path, "utf8")).toBe("theirs");
    expect(await put(path, true)).toEqual({ ok: true });
    expect(await bytesOf(path)).toEqual(BYTES);
  });

  test("is kept too when it came during the render", async () => {
    const files = createExportFiles(folder);
    const path = join(root, "a.png");
    expect(await files.place(path, false)).toEqual({ ok: true, path });
    await fs.writeFile(path, "theirs");
    expect(await files.write(path, BYTES, false)).toMatchObject({ reason: "already-exists" });
    expect(await fs.readFile(path, "utf8")).toBe("theirs");
    expect(await fs.readdir(root)).toEqual(["a.png"]);
  });

  test("a folder is never replaced", async () => {
    const path = join(root, "a.png");
    await fs.mkdir(path);
    expect(await put(path)).toMatchObject({ reason: "already-exists" });
    expect(await put(path, true)).toMatchObject({ reason: "write-failed" });
    expect((await fs.stat(path)).isDirectory()).toBe(true);
  });
});

describe("what cannot be written says why, and leaves nothing", () => {
  test("under a file, or where nothing may be written", async () => {
    await fs.writeFile(join(root, "file"), "");
    await fs.mkdir(join(root, "closed"), { mode: 0o500 });
    const before = await everything();
    for (const path of [join(root, "file", "a.png"), join(root, "closed", "a.png")]) {
      for (const overwrite of [false, true]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        const refused = await put(path, overwrite);
        expect(refused).toMatchObject({ ok: false, reason: "write-failed" });
        expect(!refused.ok && refused.message).toContain(path);
        expect(!refused.ok && refused.message).not.toContain(".tmp");
      }
    }
    expect(await everything()).toEqual(before);
  });

  test("outside the folder served, by its path or by a link", async () => {
    const outside = join(base, "outside");
    await fs.mkdir(outside);
    await fs.symlink(outside, join(root, "link"));
    for (const path of [
      join(outside, "a.png"),
      join(root, "..", "a.png"),
      join(root, "link", "a.png"),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect(await put(path, true)).toMatchObject({ ok: false, reason: "invalid-path" });
    }
    expect(await fs.readdir(outside)).toEqual([]);
  });

  test("a link put in its path during the render is not followed", async () => {
    const outside = join(base, "outside");
    await fs.mkdir(outside);
    await fs.mkdir(join(root, "out"));
    const files = createExportFiles(folder);
    const paths = [join(root, "out", "a.png"), join(root, "out", "deep", "a.png")];
    for (const path of paths) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect(await files.place(path, true)).toEqual({ ok: true, path });
    }
    await fs.rmdir(join(root, "out"));
    await fs.symlink(outside, join(root, "out"));
    for (const path of paths) {
      for (const overwrite of [false, true]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        const refused = await files.write(path, BYTES, overwrite);
        expect(refused).toMatchObject({ ok: false, reason: "write-failed" });
      }
    }
    // Not even a folder.
    expect(await fs.readdir(outside)).toEqual([]);
  });
});
