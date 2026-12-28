import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeDesignFile } from "../src/asset-usage.ts";
import type { AtomicWriteOps } from "../src/atomic-write.ts";
import { type ReadResult, readTextFile } from "../src/files.ts";
import { moveFile } from "../src/move-file.ts";
import { type SaveDesign, saveDesign } from "../src/save-design.ts";

const NODE_OPS: AtomicWriteOps = { open: fs.open, rename: fs.rename, rm: fs.rm, stat: fs.stat };
const REJECTED = { ok: false, outcome: "rejected", conflict: false };
const CONFLICT = { ok: false, outcome: "rejected", conflict: true };

let folder: string;
let path: string;
beforeEach(async () => {
  folder = await fs.mkdtemp(join(tmpdir(), "opendesign-save-"));
  path = join(folder, "a.opendesign");
});
afterEach(() => fs.rm(folder, { recursive: true, force: true }));

/** Saves `text` over `known`, with the disk's operations replaced by `ops`. */
const save = (
  known: string | null,
  text: string,
  ops: Partial<AtomicWriteOps> = {},
  more: Partial<SaveDesign> = {},
) =>
  saveDesign({
    path,
    known,
    text,
    read: () => readTextFile(path),
    write: (how) => writeDesignFile(path, text, how, { ...NODE_OPS, ...ops }),
    ...more,
  });
const onDisk = () => fs.readFile(path, "utf8");
const names = () => fs.readdir(folder);

test("the text it knew is replaced, and nothing is left beside the file", async () => {
  await fs.writeFile(path, "one");
  expect(await save("one", "two")).toEqual({ ok: true });
  expect(await onDisk()).toBe("two");
  expect(await names()).toEqual(["a.opendesign"]);
});

test("of two processes that save over the same text, one is told of the other's", async () => {
  await fs.writeFile(path, "one");
  // The check and the replacement of each, as far apart as they get.
  const slow: Partial<AtomicWriteOps> = {
    async rename(from, to) {
      await Bun.sleep(20);
      await fs.rename(from, to);
    },
  };
  const texts = ["first", "second", "third"];
  const results = await Promise.all(texts.map((text) => save("one", text, slow)));
  const won = results.findIndex(({ ok }) => ok);
  expect(results.filter(({ ok }) => ok)).toHaveLength(1);
  expect(results.filter(({ ok }) => !ok)).toMatchObject([CONFLICT, CONFLICT]);
  expect(await onDisk()).toBe(texts[won] as string);
});

/** Runs `act` once the new text is written beside the file, before the last look at it. */
const between = (act: () => Promise<unknown>): Partial<AtomicWriteOps> => ({
  async open(file, ...rest) {
    const handle = await fs.open(file, ...rest);
    if (String(file).endsWith(".tmp")) await act();
    return handle;
  },
});

describe("another program, between the check and the replacement", () => {
  test("what it wrote in place, renamed over the file, or took away is seen", async () => {
    const acts: [() => Promise<unknown>, string | null][] = [
      [() => fs.writeFile(path, "theirs"), "theirs"],
      // As long as the text before: only reading it tells.
      [() => fs.writeFile(path, "eno"), "eno"],
      [
        async () => {
          await fs.writeFile(join(folder, "new"), "renamed");
          await fs.rename(join(folder, "new"), path);
        },
        "renamed",
      ],
      [() => fs.rm(path), null],
    ];
    for (const [act, left] of acts) {
      // oxlint-disable-next-line no-await-in-loop -- one file, one program after the other
      await fs.writeFile(path, "one");
      // oxlint-disable-next-line no-await-in-loop -- one file, one program after the other
      expect(await save("one", "ours", between(act))).toMatchObject(CONFLICT);
      // oxlint-disable-next-line no-await-in-loop -- one file, one program after the other
      expect(await onDisk().catch(() => null)).toBe(left);
      // oxlint-disable-next-line no-await-in-loop -- one file, one program after the other
      expect((await names()).filter((name) => name.startsWith("."))).toEqual([]);
    }
  });

  test("a file that comes back where one was gone is not written over", async () => {
    expect(await save("one", "ours")).toEqual({ ok: true });
    await fs.rm(path);
    let looks = 0;
    const read = async (): Promise<ReadResult> => {
      const found = await readTextFile(path);
      // Right after the check: nothing looks again before it is created.
      if (++looks === 1) await fs.writeFile(path, "theirs");
      return found;
    };
    expect(await save("one", "ours", {}, { read })).toMatchObject(CONFLICT);
    expect(await onDisk()).toBe("theirs");
  });

  test("after the last look, it is lost: what no file system operation of Node prevents", async () => {
    await fs.writeFile(path, "one");
    const late: Partial<AtomicWriteOps> = {
      async rename(from, to) {
        await fs.writeFile(path, "theirs");
        await fs.rename(from, to);
      },
    };
    expect(await save("one", "ours", late)).toEqual({ ok: true });
    expect(await onDisk()).toBe("ours");
  });
});

const fails = (code: string) => async (): Promise<never> => {
  throw Object.assign(new Error(`${code}: failed`), { code });
};

const NO_ROOM = async () => ({ ok: false, message: "no room" }) as const;

describe("a save that fails", () => {
  test("on a full disk: rejected, the file as it was", async () => {
    await fs.writeFile(path, "one");
    const full = await save("one", "two", {
      async open(file, ...rest) {
        const handle = await fs.open(file, ...rest);
        handle.writeFile = fails("ENOSPC");
        return handle;
      },
    });
    expect(full).toMatchObject({ ...REJECTED, message: expect.stringContaining("ENOSPC") });
    expect(await onDisk()).toBe("one");
    expect(await names()).toEqual(["a.opendesign"]);
  });

  test("as it takes the file's place: the file says whether it did", async () => {
    await fs.writeFile(path, "one");
    // A network file system answers with an error for a rename it made.
    const landed: Partial<AtomicWriteOps> = {
      async rename(from, to) {
        await fs.rename(from, to);
        await fails("EIO")();
      },
    };
    expect(await save("one", "two", landed)).toEqual({ ok: true });
    expect(await onDisk()).toBe("two");
    expect(await save("two", "three", { rename: fails("EIO") })).toMatchObject(REJECTED);
    expect(await onDisk()).toBe("two");
  });

  test("the file unreadable after that: unknown, then told apart once it can be read", async () => {
    await fs.writeFile(path, "one");
    let gone = false;
    const read = async (): Promise<ReadResult> =>
      gone ? { ok: false, message: "EIO: i/o error" } : readTextFile(path);
    const lost: Partial<AtomicWriteOps> = {
      async rename(from, to) {
        await fs.rename(from, to);
        gone = true;
        await fails("EIO")();
      },
    };
    expect(await save("one", "two", lost, { read })).toMatchObject({ outcome: "unknown" });
    // Still unreadable: this one never touched the file.
    expect(await save("one", "two", {}, { read })).toMatchObject(REJECTED);
    gone = false;
    // The same text again: it is there. Another one: only for who kept the first.
    expect(await save("one", "two")).toEqual({ ok: true });
    expect(await save("one", "three")).toMatchObject(CONFLICT);
    expect(await save("one", "three", {}, { uncertain: "two" })).toEqual({ ok: true });
  });

  test("the copy a migration keeps first: the file is not replaced without it", async () => {
    await fs.writeFile(path, "one");
    expect(await save("one", "two", {}, { before: NO_ROOM })).toMatchObject({
      ...REJECTED,
      message: "no room",
    });
    expect(await onDisk()).toBe("one");
  });
});

test("a save while the file moves goes before the move or after it: nothing is lost", async () => {
  const to = join(folder, "b.opendesign");
  for (let round = 0; round < 20; round++) {
    // oxlint-disable-next-line no-await-in-loop -- one race after the other
    await fs.writeFile(path, "one");
    // oxlint-disable-next-line no-await-in-loop -- one race after the other
    const [saved, moved] = await Promise.all([save("one", "two"), moveFile(path, to)]);
    expect([saved.ok, moved.ok]).toEqual([true, true]);
    // oxlint-disable-next-line no-await-in-loop -- one race after the other
    const texts = await Promise.all([path, to].map((at) => readTextFile(at)));
    // Moved with the new text, or moved first and the design written again where it was.
    expect(texts.map((text) => text.ok && text.text)).toEqual(
      texts[0]?.ok === true ? ["two", "one"] : [false, "two"],
    );
    // oxlint-disable-next-line no-await-in-loop -- one race after the other
    await Promise.all([path, to].map((at) => fs.rm(at, { force: true })));
  }
});
