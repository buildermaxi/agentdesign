import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { designLockFor, LOCK_STALE_MS, withDesignLock, withLock } from "../src/file-lock.ts";

let folder: string;
beforeEach(async () => {
  folder = await fs.mkdtemp(join(tmpdir(), "opendesign-lock-"));
});
afterEach(() => fs.rm(folder, { recursive: true, force: true }));

test("one holder at a time, and nothing is left behind, whatever the length of the name (#238)", async () => {
  const path = join(folder, `${"界".repeat(77)}.opendesign`);
  let holders = 0;
  const runs = Array.from({ length: 20 }, () =>
    withDesignLock(path, async () => {
      expect(++holders).toBe(1);
      await Bun.sleep(1);
      holders--;
      return { ok: true };
    }),
  );
  expect(await Promise.all(runs)).toEqual(runs.map(() => ({ ok: true })));
  expect(await fs.readdir(folder)).toEqual([]);
});

test("a lock a crash left is taken over by one alone, and one just taken is not", async () => {
  const path = join(folder, "usage.json");
  const lock = `${path}.lock`;
  await fs.writeFile(lock, "crashed");
  const old = new Date(Date.now() - LOCK_STALE_MS - 1000);
  await fs.utimes(lock, old, old);
  let holders = 0;
  const runs = Array.from({ length: 10 }, () =>
    withLock(path, async (stillHeld) => {
      expect(++holders).toBe(1);
      await Bun.sleep(5);
      expect(await stillHeld()).toBe(true);
      holders--;
      return { ok: true };
    }),
  );
  await Promise.all(runs);
  expect(await fs.readdir(folder)).toEqual([]);
});

test("a holder that was suspended knows that it lost the lock, and leaves the new one", async () => {
  const path = join(folder, "a.opendesign");
  await withDesignLock(path, async (stillHeld) => {
    expect(await stillHeld()).toBe(true);
    await fs.writeFile(designLockFor(path), "another");
    expect(await stillHeld()).toBe(false);
    return { ok: true };
  });
  expect(await fs.readFile(designLockFor(path), "utf8")).toBe("another");
});

test("a holder at work for long keeps its lock", async () => {
  const path = join(folder, "a.opendesign");
  const order: string[] = [];
  const long = withDesignLock(path, async () => {
    await Bun.sleep(LOCK_STALE_MS + 1000);
    order.push("long");
    return { ok: true };
  });
  await Bun.sleep(50);
  const next = withDesignLock(path, async () => {
    order.push("next");
    return { ok: true };
  });
  expect(await Promise.all([long, next])).toEqual([{ ok: true }, { ok: true }]);
  expect(order).toEqual(["long", "next"]);
}, 60_000);

test("a folder where no lock can be made is said, and nothing runs", async () => {
  const taken = await withDesignLock(join(folder, "gone/a.opendesign"), async () => {
    throw new Error("It ran.");
  });
  expect(taken).toMatchObject({ ok: false, message: expect.stringContaining("ENOENT") });
});
