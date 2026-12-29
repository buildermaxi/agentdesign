import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { backupBeforeMigration, readTextFile } from "../src/files.ts";

let folder: string;
beforeEach(async () => {
  folder = await fs.mkdtemp(join(tmpdir(), "opendesign-files-"));
});
afterEach(async () => {
  await fs.rm(folder, { recursive: true, force: true });
});

test("the backup before a migration copies the file, and never overwrites an older backup", async () => {
  const path = join(folder, "a.opendesign");
  await fs.writeFile(path, "schema 0, first");
  expect(await backupBeforeMigration(path, 0)).toEqual({
    ok: true,
    backupPath: `${path}.schema-0.bak`,
  });
  await fs.writeFile(path, "schema 0, second");
  expect(await backupBeforeMigration(path, 0)).toEqual({
    ok: true,
    backupPath: `${path}.schema-0-2.bak`,
  });
  expect(await fs.readFile(`${path}.schema-0.bak`, "utf8")).toBe("schema 0, first");
  expect(await fs.readFile(`${path}.schema-0-2.bak`, "utf8")).toBe("schema 0, second");
});

test("a backup that cannot be made is a failure, not a throw", async () => {
  const result = await backupBeforeMigration(join(folder, "missing.opendesign"), 0);
  expect(result.ok).toBe(false);
});

test("reading a missing file is a failure, not a throw, that says it is missing", async () => {
  for (const path of ["missing.opendesign", "missing/a.opendesign"]) {
    // oxlint-disable-next-line no-await-in-loop -- one path after the other
    expect(await readTextFile(join(folder, path))).toMatchObject({ ok: false, missing: true });
  }
  await fs.writeFile(join(folder, "file"), "");
  expect(await readTextFile(join(folder, "file", "a.opendesign"))).toMatchObject({
    ok: false,
    missing: true,
  });
  await fs.writeFile(join(folder, "a.opendesign"), "text");
  expect(await readTextFile(join(folder, "a.opendesign"))).toEqual({ ok: true, text: "text" });
});

test("only a regular file is read: a folder or a named pipe fails at once, never waits", async () => {
  const pipe = join(folder, "pipe.opendesign");
  Bun.spawnSync(["mkfifo", pipe]);
  await fs.mkdir(join(folder, "folder.opendesign"));
  // One that waited for a writer of the pipe would never end: the limit of the test says so.
  for (const name of ["pipe", "folder"]) {
    // oxlint-disable-next-line no-await-in-loop -- one path after the other
    const read = await readTextFile(join(folder, `${name}.opendesign`));
    // Something is there: not missing, so it is never written over (#237).
    expect({ name, ok: read.ok, missing: !read.ok && read.missing === true }).toEqual({
      name,
      ok: false,
      missing: false,
    });
  }
  await fs.writeFile(join(folder, "a.opendesign"), "text");
  expect(await readTextFile(join(folder, "a.opendesign"))).toEqual({ ok: true, text: "text" });
});

const bytes = (text: string) => new TextEncoder().encode(text).byteLength;

test("the backup of a file with a long name fits the file system: its name is shortened (#238)", async () => {
  // 242 UTF-8 bytes: `.schema-11.bak` after it would make 256, one past the limit of 255.
  const name = `${"界".repeat(77)}.opendesign`;
  const path = join(folder, name);
  await fs.writeFile(path, "schema 11, first");
  const first = await backupBeforeMigration(path, 11);
  await fs.writeFile(path, "schema 11, second");
  const second = await backupBeforeMigration(path, 11);
  if (!first.ok || !second.ok) throw new Error("no backup");
  const names = [basename(first.backupPath ?? ""), basename(second.backupPath ?? "")];
  expect(names[0]).toEndWith(".schema-11.bak");
  expect(names[1]).toEndWith(".schema-11-2.bak");
  for (const backup of names) {
    expect(bytes(backup)).toBeLessThanOrEqual(255);
    // Cut between characters, and as little as needed.
    expect(name.startsWith(backup.slice(0, backup.indexOf(".schema-")))).toBe(true);
    expect(bytes(backup)).toBeGreaterThan(252);
  }
  expect(await fs.readFile(first.backupPath ?? "", "utf8")).toBe("schema 11, first");
  expect(await fs.readFile(second.backupPath ?? "", "utf8")).toBe("schema 11, second");

  // A name with room keeps the whole name, as before.
  const short = join(folder, `${"界".repeat(70)}.opendesign`);
  await fs.writeFile(short, "x");
  expect(await backupBeforeMigration(short, 11)).toEqual({
    ok: true,
    backupPath: `${short}.schema-11.bak`,
  });
});
