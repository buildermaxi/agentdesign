import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type AtomicWriteOps,
  createFileAtomic,
  type CreateFileOps,
  temporaryFor,
  writeFileAtomic,
} from "../src/atomic-write.ts";

let folder: string;
beforeEach(async () => {
  folder = await fs.mkdtemp(join(tmpdir(), "opendesign-write-"));
});
afterEach(async () => {
  await fs.rm(folder, { recursive: true, force: true });
});

const NODE_OPS: AtomicWriteOps = { open: fs.open, rename: fs.rename, rm: fs.rm, stat: fs.stat };

describe("writeFileAtomic", () => {
  test("writes a new file, then replaces it, leaving no temporary file", async () => {
    const path = join(folder, "a.opendesign");
    expect(await writeFileAtomic(path, "one")).toEqual({ ok: true });
    expect(await writeFileAtomic(path, "two")).toEqual({ ok: true });
    expect(await fs.readFile(path, "utf8")).toBe("two");
    expect(await fs.readdir(folder)).toEqual(["a.opendesign"]);
  });

  test("keeps the permissions of the file it replaces", async () => {
    const path = join(folder, "a.opendesign");
    await fs.writeFile(path, "one", { mode: 0o600 });
    await fs.chmod(path, 0o600);
    await writeFileAtomic(path, "two");
    expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
  });

  test("a write that fails half way leaves the previous file intact and no temporary file", async () => {
    const path = join(folder, "a.opendesign");
    await fs.writeFile(path, "previous");
    const ops: AtomicWriteOps = {
      ...NODE_OPS,
      open: (async (file: string, flags: string, mode?: number) => {
        const handle = await fs.open(file, flags, mode);
        if (flags !== "wx") return handle;
        // The temporary file gets part of the text, then the disk fails.
        return Object.assign(Object.create(handle) as fs.FileHandle, {
          writeFile: async () => {
            await handle.writeFile("partial", "utf8");
            throw new Error("ENOSPC: no space left on device");
          },
          close: () => handle.close(),
        });
      }) as AtomicWriteOps["open"],
    };
    const result = await writeFileAtomic(path, "next", ops);
    expect(result).toEqual({ ok: false, message: "ENOSPC: no space left on device" });
    expect(await fs.readFile(path, "utf8")).toBe("previous");
    expect(await fs.readdir(folder)).toEqual(["a.opendesign"]);
  });

  test("a failed rename leaves the previous file intact and no temporary file", async () => {
    const path = join(folder, "a.opendesign");
    await fs.writeFile(path, "previous");
    const ops: AtomicWriteOps = {
      ...NODE_OPS,
      rename: async () => {
        throw new Error("EXDEV: cross-device link not permitted");
      },
    };
    expect((await writeFileAtomic(path, "next", ops)).ok).toBe(false);
    expect(await fs.readFile(path, "utf8")).toBe("previous");
    expect(await fs.readdir(folder)).toEqual(["a.opendesign"]);
  });

  test("a failed rename names the file once, not its temporary file", async () => {
    const path = join(folder, "a.opendesign");
    const ops: AtomicWriteOps = {
      ...NODE_OPS,
      rename: async (from, to) => {
        throw new Error(`EPERM: operation not permitted, rename '${from}' -> '${to}'`);
      },
    };
    const message = `EPERM: operation not permitted, rename '${path}'`;
    // `replacing`: only reading the file again tells whether it was.
    const failed = { ok: false, message, replacing: true } as const;
    expect(await writeFileAtomic(path, "next", ops)).toEqual(failed);
  });

  test("writing through a symbolic link replaces the target and keeps the link", async () => {
    const target = join(folder, "real.opendesign");
    const link = join(folder, "link.opendesign");
    await fs.writeFile(target, "one");
    await fs.symlink(target, link);
    expect(await writeFileAtomic(link, "two")).toEqual({ ok: true });
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, "utf8")).toBe("two");
  });

  test("a broken symbolic link is refused, not replaced by a file", async () => {
    const link = join(folder, "link.opendesign");
    await fs.symlink(join(folder, "gone.opendesign"), link);
    expect((await writeFileAtomic(link, "two")).ok).toBe(false);
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    expect(await fs.readdir(folder)).toEqual(["link.opendesign"]);
  });

  test("once the file is replaced, a failed folder sync does not report the write as failed", async () => {
    const path = join(folder, "a.opendesign");
    const ops: AtomicWriteOps = {
      ...NODE_OPS,
      open: (async (file: string, flags: string, mode?: number) => {
        if (file === folder) throw new Error("EINVAL: invalid argument");
        return fs.open(file, flags, mode);
      }) as AtomicWriteOps["open"],
    };
    expect(await writeFileAtomic(path, "new", ops)).toEqual({ ok: true });
    expect(await fs.readFile(path, "utf8")).toBe("new");
  });

  test("a folder it cannot write to fails without throwing, naming the file asked", async () => {
    const path = join(folder, "missing", "a.opendesign");
    const result = await writeFileAtomic(path, "x");
    expect(result).toEqual({ ok: false, message: expect.stringContaining(`'${path}'`) });
    expect(result).not.toMatchObject({ message: expect.stringContaining(".tmp") });
  });
});

/** Starts the write loop on `path`; `acked` resolves once revision `n` is acknowledged. */
function writeLoop(path: string, size: number) {
  const child = Bun.spawn(
    [process.execPath, join(import.meta.dir, "fixtures/write-loop.ts"), path, String(size)],
    {
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const decoder = new TextDecoder();
  let output = "";
  const reader = child.stdout.getReader();
  async function acked(revision: number): Promise<void> {
    if (output.includes(`ack ${revision}\n`)) return;
    const { value, done } = await reader.read();
    if (done) throw new Error(`The write loop stopped: ${await new Response(child.stderr).text()}`);
    output += decoder.decode(value, { stream: true });
    return acked(revision);
  }
  return { child, acked };
}

async function kill(child: ReturnType<typeof Bun.spawn>): Promise<void> {
  child.kill("SIGKILL");
  await child.exited;
}

describe("durability, killing a real process", () => {
  const SIZE = 2_000_000;
  const complete = (text: string) => {
    const parsed = JSON.parse(text) as { revision: number; filler: string };
    expect(parsed.filler.length).toBe(SIZE);
    return parsed.revision;
  };

  test("killed during a write, the file is a complete one, the previous or the new", async () => {
    const path = join(folder, "a.opendesign");
    const delays = [0, 15, 40, 75, 110, 160, 220, 300];
    const runs = delays.map(async (delay, run) => {
      const own = `${path}.${run}`;
      const { child, acked } = writeLoop(own, SIZE);
      await acked(1);
      await Bun.sleep(delay);
      await kill(child);
      return complete(await fs.readFile(own, "utf8"));
    });
    const revisions = await Promise.all(runs);
    expect(revisions.every((revision) => revision >= 1)).toBe(true);
  }, 60_000);

  test("after a write is acknowledged, killing the process and reading gives that write or a later one", async () => {
    const path = join(folder, "a.opendesign");
    const { child, acked } = writeLoop(path, SIZE);
    await acked(3);
    await kill(child);
    expect(complete(await fs.readFile(path, "utf8"))).toBeGreaterThanOrEqual(3);
  }, 60_000);
});

describe("createFileAtomic", () => {
  const CREATE_OPS: CreateFileOps = { open: fs.open, rm: fs.rm, link: fs.link };

  test("creates the file with its text, leaving no temporary file", async () => {
    const path = join(folder, "new.opendesign");
    expect(await createFileAtomic(path, "text")).toEqual({ ok: true });
    expect(await fs.readFile(path, "utf8")).toBe("text");
    expect(await fs.readdir(folder)).toEqual(["new.opendesign"]);
  });

  test("never replaces anything at the path: a file, a folder, a link, a broken link", async () => {
    await fs.writeFile(join(folder, "file.opendesign"), "theirs");
    await fs.mkdir(join(folder, "folder.opendesign"));
    await fs.symlink(join(folder, "file.opendesign"), join(folder, "link.opendesign"));
    await fs.symlink(join(folder, "gone"), join(folder, "broken.opendesign"));
    for (const name of ["file", "folder", "link", "broken"]) {
      // oxlint-disable-next-line no-await-in-loop -- one path after the other
      const result = await createFileAtomic(join(folder, `${name}.opendesign`), "mine");
      expect({ name, ...result }).toMatchObject({ name, ok: false, exists: true });
    }
    expect(await fs.readFile(join(folder, "file.opendesign"), "utf8")).toBe("theirs");
    await expect(fs.stat(join(folder, "gone"))).rejects.toThrow();
    expect((await fs.readdir(folder)).toSorted()).toEqual([
      "broken.opendesign",
      "file.opendesign",
      "folder.opendesign",
      "link.opendesign",
    ]);
  });

  test("of two creations at once, one wins and the other finds the file there", async () => {
    const path = join(folder, "race.opendesign");
    const results = await Promise.all([
      createFileAtomic(path, "one"),
      createFileAtomic(path, "two"),
    ]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ exists: true });
    expect(["one", "two"]).toContain(await fs.readFile(path, "utf8"));
    expect(await fs.readdir(folder)).toEqual(["race.opendesign"]);
  });

  test("a write that fails leaves nothing behind, and the path is not taken", async () => {
    const path = join(folder, "new.opendesign");
    const ops: CreateFileOps = {
      ...CREATE_OPS,
      open: (async (file: string, flags: string, mode?: number) => {
        const handle = await fs.open(file, flags, mode);
        return Object.assign(Object.create(handle) as fs.FileHandle, {
          writeFile: async () => {
            await handle.writeFile("partial", "utf8");
            throw new Error("ENOSPC: no space left on device");
          },
          close: () => handle.close(),
        });
      }) as CreateFileOps["open"],
    };
    expect(await createFileAtomic(path, "text", ops)).toEqual({
      ok: false,
      exists: false,
      message: "ENOSPC: no space left on device",
    });
    expect(await fs.readdir(folder)).toEqual([]);
  });

  test("with no hard links, the file is still created exclusively", async () => {
    const noLinks: CreateFileOps = {
      ...CREATE_OPS,
      link: async () => {
        throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      },
    };
    const path = join(folder, "new.opendesign");
    expect(await createFileAtomic(path, "text", noLinks)).toEqual({ ok: true });
    expect(await fs.readFile(path, "utf8")).toBe("text");
    expect(await createFileAtomic(path, "again", noLinks)).toMatchObject({ exists: true });
    expect(await fs.readFile(path, "utf8")).toBe("text");
    expect(await fs.readdir(folder)).toEqual(["new.opendesign"]);
  });

  test("a folder that does not exist: a failure, not `exists`, naming the file asked", async () => {
    const path = join(folder, "no", "new.opendesign");
    const result = await createFileAtomic(path, "text");
    const message = expect.stringContaining(`'${path}'`);
    expect(result).toEqual({ ok: false, exists: false, message });
    expect(result).not.toMatchObject({ message: expect.stringContaining(".tmp") });
  });
});

/** Ops whose `close` fails once the text is written. */
const closeFails = (link: CreateFileOps["link"]): CreateFileOps => ({
  rm: fs.rm,
  link,
  open: (async (file: string, flags: string, mode?: number) => {
    const handle = await fs.open(file, flags, mode);
    return Object.assign(Object.create(handle) as fs.FileHandle, {
      writeFile: (data: string, encoding: BufferEncoding) => handle.writeFile(data, encoding),
      sync: () => handle.sync(),
      close: async () => {
        await handle.close();
        throw new Error("EIO: i/o error, close");
      },
    });
  }) as CreateFileOps["open"],
});

const noLinks: CreateFileOps["link"] = async () => {
  throw Object.assign(new Error("EPERM"), { code: "EPERM" });
};

describe("createFileAtomic: review", () => {
  test("a close that fails leaves nothing behind, with hard links or without", async () => {
    for (const link of [fs.link, noLinks]) {
      const path = join(folder, "new.opendesign");
      // oxlint-disable-next-line no-await-in-loop -- one case after the other
      const result = await createFileAtomic(path, "text", closeFails(link));
      expect(result).toMatchObject({ ok: false, exists: false });
      // oxlint-disable-next-line no-await-in-loop -- one case after the other
      expect(await fs.readdir(folder)).toEqual([]);
    }
  });
});

describe("a long file name (#238)", () => {
  /** 242 UTF-8 bytes: a name the file system takes, 13 bytes short of its limit of 255. */
  const LONG = `${"界".repeat(77)}.opendesign`;

  test("its temporary file has a short name, whatever the length of the file's", () => {
    const temporary = temporaryFor(join(folder, LONG));
    expect(dirname(temporary)).toBe(folder);
    const name = basename(temporary);
    // Hidden, `.tmp`: what the libraries' cleanups remove.
    expect(name).toMatch(/^\.opendesign-[0-9a-f]{24}\.tmp$/);
    expect(temporaryFor(join(folder, "a"))).not.toBe(temporaryFor(join(folder, "a")));
  });

  test("is written, then replaced, leaving no temporary file", async () => {
    const path = join(folder, LONG);
    expect(new TextEncoder().encode(LONG).byteLength).toBe(242);
    expect(await writeFileAtomic(path, "one")).toEqual({ ok: true });
    expect(await writeFileAtomic(path, "two")).toEqual({ ok: true });
    expect(await fs.readFile(path, "utf8")).toBe("two");
    expect(await fs.readdir(folder)).toEqual([LONG]);
  });

  test("is created, leaving no temporary file, and never over a file there", async () => {
    const path = join(folder, LONG);
    expect(await createFileAtomic(path, "one")).toEqual({ ok: true });
    expect(await createFileAtomic(path, "two")).toMatchObject({ ok: false, exists: true });
    expect(await fs.readFile(path, "utf8")).toBe("one");
    expect(await fs.readdir(folder)).toEqual([LONG]);
  });
});
