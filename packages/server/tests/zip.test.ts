import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openZip, writeZip, type ZipLimits } from "../src/zip.ts";

const LIMITS: ZipLimits = { maxFileBytes: 1 << 20, maxEntries: 10, maxTotalBytes: 1 << 20 };
const text = (value: string) => new TextEncoder().encode(value);

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), "opendesign-zip-"));
});
afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

/** A zip of two entries, `a.txt` deflated and `b.bin` stored, as bytes. */
async function sample(): Promise<Uint8Array> {
  const path = join(root, "sample.zip");
  const written = await writeZip(path, [
    { name: "a.txt", deflate: true, bytes: async () => text("hello ".repeat(100)) },
    { name: "b.bin", deflate: false, bytes: async () => new Uint8Array([1, 2, 3, 4]) },
  ]);
  expect(written).toEqual({ ok: true });
  return new Uint8Array(await fs.readFile(path));
}

/** Opens `bytes` as a zip file. */
async function open(bytes: Uint8Array, limits = LIMITS) {
  const path = join(root, `case-${Math.random().toString(36).slice(2)}.zip`);
  await fs.writeFile(path, bytes);
  return openZip(path, limits);
}

/** Offsets in `sample()`: its second local header, its central directory, its end record. */
function layout(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const end = bytes.byteLength - 22;
  const central = view.getUint32(end + 16, true);
  const secondCentral = central + 46 + view.getUint16(central + 28, true);
  return { view, end, central, secondCentral };
}

describe("the zip container", () => {
  test("reads back what it wrote, inflated and checked", async () => {
    const opened = await open(await sample());
    if (!opened.ok) throw new Error(opened.message);
    const { zip } = opened;
    expect(zip.entries.map((entry) => [entry.name, entry.method, entry.size])).toEqual([
      ["a.txt", 8, 600],
      ["b.bin", 0, 4],
    ]);
    const a = await zip.read(zip.entries[0] as never, 1000);
    expect(a.ok && new TextDecoder().decode(a.bytes)).toBe("hello ".repeat(100));
    expect(await zip.read(zip.entries[0] as never, 599)).toMatchObject({ reason: "too-large" });
    const b = await zip.read(zip.entries[1] as never, 4);
    expect(b.ok && [...b.bytes]).toEqual([1, 2, 3, 4]);
    await zip.close();
  });

  test("the same entries give the same bytes", async () => {
    expect(await sample()).toEqual(await sample());
  });

  test("never leaves a partial file, nor anything, when a source fails", async () => {
    const path = join(root, "partial.zip");
    const written = await writeZip(path, [
      { name: "a", deflate: false, bytes: async () => new Uint8Array(10) },
      {
        name: "b",
        deflate: false,
        bytes: async () => {
          throw new Error("gone");
        },
      },
    ]);
    expect(written).toEqual({ ok: false, exists: false, message: "gone" });
    expect(await fs.readdir(root)).toEqual([]);
  });

  test("refuses past its limits: the file, the entries, the total", async () => {
    const bytes = await sample();
    expect(await open(bytes, { ...LIMITS, maxFileBytes: 100 })).toMatchObject({
      reason: "too-large",
    });
    expect(await open(bytes, { ...LIMITS, maxEntries: 1 })).toMatchObject({ reason: "too-large" });
    expect(await open(bytes, { ...LIMITS, maxTotalBytes: 603 })).toMatchObject({
      reason: "too-large",
    });
  });

  test("refuses zip64, encryption and other compression methods", async () => {
    const zip64 = await sample();
    layout(zip64).view.setUint32(layout(zip64).secondCentral + 24, 0xffffffff, true);
    expect(await open(zip64)).toMatchObject({ reason: "unsupported" });

    const encrypted = await sample();
    layout(encrypted).view.setUint16(layout(encrypted).secondCentral + 8, 0x0001, true);
    expect(await open(encrypted)).toMatchObject({ reason: "unsupported" });

    const bzip = await sample();
    layout(bzip).view.setUint16(layout(bzip).secondCentral + 10, 12, true);
    expect(await open(bzip)).toMatchObject({ reason: "unsupported" });
  });

  test("refuses headers that disagree, names twice, overlapping entries and damaged data", async () => {
    // The central directory names the entry otherwise than its local header.
    const renamed = await sample();
    const { secondCentral } = layout(renamed);
    renamed[secondCentral + 46] = "c".charCodeAt(0);
    expect(await open(renamed)).toMatchObject({ reason: "invalid-zip" });

    // Both entries under one name.
    const twice = await sample();
    const twiceLayout = layout(twice);
    twice.set(text("a.txt"), twiceLayout.secondCentral + 46);
    expect(await open(twice)).toMatchObject({ reason: "invalid-zip" });

    // An entry hidden in another one's data: the same bytes counted twice.
    expect(await open(await overlapping())).toMatchObject({
      reason: "invalid-zip",
      message: "Two entries overlap.",
    });

    // A stored byte changed: its CRC-32 no longer matches.
    const damaged = await sample();
    const damagedLayout = layout(damaged);
    const storedAt = damagedLayout.central - 4;
    damaged[storedAt] = 99;
    const opened = await open(damaged);
    if (!opened.ok) throw new Error(opened.message);
    expect(await opened.zip.read(opened.zip.entries[1] as never, 4)).toMatchObject({
      reason: "invalid-zip",
    });
    await opened.zip.close();
  });

  test("refuses a central directory larger than its entries can be, before reading it (review of #159)", async () => {
    // No entry, and a central directory said to span the whole file: refused from the numbers.
    const bytes = new Uint8Array(4096 + 22);
    const view = new DataView(bytes.buffer);
    const end = 4096;
    view.setUint32(end, 0x06054b50, true);
    view.setUint32(end + 12, 4096, true);
    view.setUint32(end + 16, 0, true);
    expect(await open(bytes)).toMatchObject({
      reason: "invalid-zip",
      message: "The central directory is larger than its entries can be.",
    });
  });

  test("refuses a file cut short or with no end record", async () => {
    const bytes = await sample();
    expect(await open(bytes.subarray(0, bytes.byteLength - 10))).toMatchObject({
      reason: "invalid-zip",
    });
    expect(await open(bytes.subarray(0, 10))).toMatchObject({ reason: "invalid-zip" });
    // The central directory said to be past the end record.
    const outside = await sample();
    layout(outside).view.setUint32(layout(outside).end + 16, outside.byteLength, true);
    expect(await open(outside)).toMatchObject({ reason: "invalid-zip" });
  });
});

/**
 * A zip whose stored entry `outer` holds, as its data, a complete local header and data of entry
 * `inner`, which the central directory lists too: every header agrees, only the spans overlap.
 */
async function overlapping(): Promise<Uint8Array> {
  const innerPath = join(root, "inner.zip");
  await writeZip(innerPath, [{ name: "inner", deflate: false, bytes: async () => text("x") }]);
  const inner = new Uint8Array(await fs.readFile(innerPath));
  const innerLayout = layout(inner);
  const innerLocal = inner.subarray(0, innerLayout.central);
  const innerCentral = inner.slice(innerLayout.central, innerLayout.end);

  const outerPath = join(root, "outer.zip");
  await writeZip(outerPath, [{ name: "outer", deflate: false, bytes: async () => innerLocal }]);
  const outer = new Uint8Array(await fs.readFile(outerPath));
  const outerLayout = layout(outer);
  // `inner`'s local header starts where `outer`'s data does.
  new DataView(innerCentral.buffer).setUint32(42, 30 + "outer".length, true);
  const centralBytes = outerLayout.end - outerLayout.central + innerCentral.byteLength;
  const result = new Uint8Array(outer.byteLength + innerCentral.byteLength);
  result.set(outer.subarray(0, outerLayout.end), 0);
  result.set(innerCentral, outerLayout.end);
  result.set(outer.subarray(outerLayout.end), outerLayout.end + innerCentral.byteLength);
  const end = result.byteLength - 22;
  const view = new DataView(result.buffer);
  view.setUint16(end + 8, 2, true);
  view.setUint16(end + 10, 2, true);
  view.setUint32(end + 12, centralBytes, true);
  return result;
}

test("with no hard links, a failed rename leaves no empty file at the destination (delta review)", async () => {
  const path = join(root, "nolinks.zip");
  const noLinks = Object.assign(new Error("not supported"), { code: "ENOTSUP" });
  const link = spyOn(fs, "link").mockRejectedValue(noLinks);
  const rename = spyOn(fs, "rename").mockRejectedValue(new Error("rename failed"));
  try {
    const written = await writeZip(
      path,
      [{ name: "a", deflate: false, bytes: async () => new Uint8Array([1]) }],
      { replace: false },
    );
    expect(written).toEqual({ ok: false, exists: false, message: "rename failed" });
    expect(link).toHaveBeenCalled();
  } finally {
    link.mockRestore();
    rename.mockRestore();
  }
  expect(await fs.readdir(root)).not.toContain("nolinks.zip");
});

test("a zip with a long name is written, and leaves no temporary file (#238)", async () => {
  // 238 UTF-8 bytes: a name the file system takes, 17 bytes short of its limit of 255.
  const name = `${"界".repeat(78)}.zip`;
  const written = await writeZip(join(root, name), [
    { name: "a", deflate: false, bytes: async () => new Uint8Array(1) },
  ]);
  expect(written).toEqual({ ok: true });
  expect(await fs.readdir(root)).toEqual([name]);
});
