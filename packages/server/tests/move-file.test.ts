import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { moveFile } from "../src/move-file.ts";

const folders: string[] = [];
afterEach(async () => {
  await Promise.all(folders.splice(0).map((path) => fs.rm(path, { recursive: true })));
});

/** A folder holding `a`, whose text is "a". */
async function setUp() {
  const folder = await fs.mkdtemp(join(tmpdir(), "opendesign-move-"));
  folders.push(folder);
  const a = join(folder, "a");
  await fs.writeFile(a, "a");
  return { a, b: join(folder, "b"), names: async () => (await fs.readdir(folder)).toSorted() };
}

const refusing = (code: string) => async () => {
  throw Object.assign(new Error(code), { code });
};

describe("moveFile", () => {
  test("moves to a free path, and leaves nothing at the old one", async () => {
    const { a, b, names } = await setUp();
    expect(await moveFile(a, b)).toEqual({ ok: true });
    expect([await names(), await fs.readFile(b, "utf8")]).toEqual([["b"], "a"]);
  });

  test("never replaces a file, unless told to", async () => {
    const { a, b, names } = await setUp();
    await fs.writeFile(b, "b");
    expect(await moveFile(a, b)).toMatchObject({ ok: false, reason: "taken" });
    expect([await names(), await fs.readFile(b, "utf8")]).toEqual([["a", "b"], "b"]);
    expect(await moveFile(a, b, { replace: true })).toEqual({ ok: true });
    expect([await names(), await fs.readFile(b, "utf8")]).toEqual([["b"], "a"]);
  });

  test("a broken link at the new path is something there", async () => {
    const { a, b, names } = await setUp();
    await fs.symlink("nowhere", b);
    expect(await moveFile(a, b)).toMatchObject({ ok: false, reason: "taken" });
    expect(await names()).toEqual(["a", "b"]);
  });

  test("replacing another name of the same file leaves the new name alone", async () => {
    const { a, b, names } = await setUp();
    await fs.link(a, b);
    expect(await moveFile(a, b, { replace: true })).toEqual({ ok: true });
    expect([await names(), await fs.readFile(b, "utf8")]).toEqual([["b"], "a"]);
  });

  test.each(["EXDEV", "ENOTSUP"])(
    "where a link fails with %s, the file is copied",
    async (code) => {
      const { a, b, names } = await setUp();
      // A file others may read only: its copy too, and it is moved all the same.
      await fs.chmod(a, 0o444);
      expect(await moveFile(a, b, { link: refusing(code) })).toEqual({ ok: true });
      expect([await names(), await fs.readFile(b, "utf8")]).toEqual([["b"], "a"]);
      expect((await fs.stat(b)).mode & 0o777).toBe(0o444);
    },
  );

  test.each([
    ["with hard links", {}],
    ["without", { link: refusing("ENOTSUP") }],
  ])(
    "onto another disk, %s: what is there is replaced, or stays if the old name cannot go",
    async (_, link) => {
      const { a, b, names } = await setUp();
      await fs.writeFile(b, "b");
      // Another disk: no rename from `a`.
      const rename = async (from: string, to: string) =>
        from === a ? refusing("EXDEV")() : fs.rename(from, to);
      const options = { replace: true, rename, ...link };
      const unlink = refusing("EACCES");
      expect(await moveFile(a, b, { ...options, unlink })).toMatchObject({ reason: "failed" });
      expect([await names(), await fs.readFile(a, "utf8"), await fs.readFile(b, "utf8")]).toEqual([
        ["a", "b"],
        "a",
        "b",
      ]);
      expect(await moveFile(a, b, options)).toEqual({ ok: true });
      expect([await names(), await fs.readFile(b, "utf8")]).toEqual([["b"], "a"]);
      // Nothing to put back: the copy goes.
      await fs.rename(b, a);
      expect(await moveFile(a, b, { ...options, unlink })).toMatchObject({ reason: "failed" });
      expect(await names()).toEqual(["a"]);
    },
  );

  test("onto another disk, what is there stays when it cannot be kept aside or replaced", async () => {
    const { a, b, names } = await setUp();
    await fs.writeFile(b, "b");
    const exdev = refusing("EXDEV");
    const onlyAside = async (from: string, to: string) =>
      from === b || to !== b || from === a || (await fs.readFile(from, "utf8")) === "a"
        ? refusing(from === a ? "EXDEV" : "EACCES")()
        : fs.rename(from, to);
    for (const options of [
      { link: refusing("EACCES"), rename: exdev },
      { link: refusing("ENOTSUP"), rename: onlyAside },
      { rename: onlyAside },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect(await moveFile(a, b, { replace: true, ...options })).toMatchObject({ ok: false });
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect([await names(), await fs.readFile(b, "utf8")]).toEqual([["a", "b"], "b"]);
    }
  });

  test("a folder is never replaced", async () => {
    const { a, b, names } = await setUp();
    await fs.mkdir(b);
    const rename = refusing("EXDEV");
    expect(await moveFile(a, b, { replace: true, rename })).toMatchObject({ reason: "failed" });
    expect(await names()).toEqual(["a", "b"]);
    expect((await fs.stat(b)).isDirectory()).toBe(true);
  });

  test("a name that differs by its case: the only one is changed, another there is taken", async () => {
    const { a, names } = await setUp();
    const upper = join(dirname(a), "A");
    expect(await moveFile(a, upper)).toEqual({ ok: true });
    expect(await names()).toEqual(["A"]);
    // A disk that tells them apart may hold both: a hard link, a symbolic link.
    if (process.platform !== "linux") return;
    await fs.link(upper, a);
    expect(await moveFile(upper, a)).toMatchObject({ reason: "taken" });
    await fs.rm(a);
    await fs.symlink("A", a);
    expect(await moveFile(upper, a)).toMatchObject({ reason: "taken" });
    expect(await names()).toEqual(["A", "a"]);
    expect(await moveFile(upper, a, { replace: true })).toEqual({ ok: true });
    expect([await names(), await fs.readFile(a, "utf8")]).toEqual([["a"], "a"]);
  });

  test("a file gone, or a folder that is not there, moves nothing", async () => {
    const { a, b, names } = await setUp();
    expect(await moveFile(b, a)).toMatchObject({ ok: false, reason: "failed" });
    for (const replace of [false, true]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect(await moveFile(a, join(b, "c"), { replace })).toMatchObject({
        ok: false,
        reason: "failed",
      });
    }
    expect(await names()).toEqual(["a"]);
  });
});

describe("a long file name (#238)", () => {
  /** 242 UTF-8 bytes: a name the file system takes, 13 bytes short of its limit of 255. */
  const LONG = `${"界".repeat(77)}.opendesign`;

  test("onto another disk, the file is copied, over what is there or not", async () => {
    const { a, names } = await setUp();
    const long = join(dirname(a), LONG);
    expect(await moveFile(a, long, { link: refusing("EXDEV") })).toEqual({ ok: true });
    expect([await names(), await fs.readFile(long, "utf8")]).toEqual([[LONG], "a"]);

    // Replacing: the rename fails across disks, a copy is renamed over what is kept aside.
    await fs.writeFile(a, "next");
    const rename = async (from: string, to: string) => {
      if (from === a) throw Object.assign(new Error("EXDEV"), { code: "EXDEV" });
      await fs.rename(from, to);
    };
    expect(await moveFile(a, long, { replace: true, rename })).toEqual({ ok: true });
    expect([await names(), await fs.readFile(long, "utf8")]).toEqual([[LONG], "next"]);
  });
});
