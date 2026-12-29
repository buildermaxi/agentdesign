import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCredentials } from "../src/credentials.ts";

const HOME = "https://design.example.com";
const LAB = "https://lab.example.com";
const PASS = { "cf-access-client-id": "id", "cf-access-client-secret": "s3cret" };

let folder: string;
let reads: number;
beforeEach(async () => {
  folder = await fs.mkdtemp(join(tmpdir(), "opendesign-credentials-"));
  reads = 0;
});
afterEach(() => fs.rm(folder, { recursive: true, force: true }));

const start = (safe = true) =>
  createCredentials({
    tokens: join(folder, "servers.json"),
    headers: join(folder, "server-headers.json"),
    vault: {
      safe,
      encryptString: (text) => Buffer.from([...text].toReversed().join("")),
      decryptString(bytes) {
        reads++;
        return [...bytes.toString()].toReversed().join("");
      },
    },
  });
const onDisk = async () =>
  (
    await Promise.all(
      (await fs.readdir(folder)).map((name) => fs.readFile(join(folder, name), "utf8")),
    )
  ).join("\n");

test("the secrets of a server are kept for it alone, encrypted", async () => {
  const now = start();
  now.of(HOME).tokens.keep("od_person_1");
  now.of(HOME).keepHeaders(PASS);
  expect(await onDisk()).not.toContain("od_person_1");
  expect(await onDisk()).not.toContain("s3cret");
  const next = start();
  expect(next.of(HOME).passes).toBe(true);
  // Telling that there are some opens none.
  expect(reads).toBe(0);
  expect([next.of(HOME).token(), next.of(HOME).headers()]).toEqual(["od_person_1", PASS]);
  expect([next.of(LAB).token(), next.of(LAB).headers(), next.of(LAB).passes]).toEqual([
    null,
    {},
    false,
  ]);
});

test("a server forgotten leaves nothing, on the disk nor here", async () => {
  const now = start();
  now.of(HOME).tokens.keep("od_person_1");
  now.of(HOME).keepHeaders(PASS);
  now.of(HOME).forget();
  expect(await fs.readdir(folder)).toEqual([]);
  expect([now.of(HOME).token(), now.of(HOME).headers(), now.of(HOME).passes]).toEqual([
    null,
    {},
    false,
  ]);
});

test("the headers of the command line are those of this start alone", async () => {
  const now = start();
  now.of(HOME).lendHeaders(PASS);
  expect([now.of(HOME).headers(), now.of(HOME).passes]).toEqual([PASS, true]);
  expect(await fs.readdir(folder)).toEqual([]);
});

test("with no safe place, they last as long as the app, and nothing is written", async () => {
  const now = start(false);
  expect(now.kept).toBe(false);
  now.of(HOME).tokens.keep("od_person_1");
  now.of(HOME).keepHeaders(PASS);
  expect([now.of(HOME).token(), now.of(HOME).headers()]).toEqual(["od_person_1", PASS]);
  expect(await fs.readdir(folder)).toEqual([]);
  expect(start(false).of(HOME).token()).toBeNull();
});

test("a file that cannot be read is not one with nothing in it", async () => {
  const now = start();
  now.of(HOME).tokens.keep("od_person_1");
  now.of(HOME).keepHeaders(PASS);
  const files = (await fs.readdir(folder)).map((name) => join(folder, name));
  const allow = (mode: number) => Promise.all(files.map((file) => fs.chmod(file, mode)));
  await allow(0o200);
  try {
    expect(now.of(HOME).forget()).toBe(false);
    // Nor written over: it may hold the secrets of other servers.
    now.of("https://other.example.com").tokens.keep("od_person_2");
  } finally {
    await allow(0o600);
  }
  expect(start().of(HOME).token()).toBe("od_person_1");
  expect(now.of(HOME).forget()).toBe(true);
  expect(await fs.readdir(folder)).toEqual([]);
});

test("a damaged file keeps no server in the list: it goes, whatever it held", async () => {
  const now = start();
  now.of(HOME).tokens.keep("od_person_1");
  const [name] = await fs.readdir(folder);
  await fs.writeFile(join(folder, name!), '{"https://');
  expect(start().of(HOME).forget()).toBe(true);
  expect(await fs.readdir(folder)).toEqual([]);
});

test("what cannot be taken off the disk is told, and is not read again", async () => {
  const now = start();
  now.of(HOME).tokens.keep("od_person_1");
  now.of(HOME).keepHeaders(PASS);
  await fs.chmod(folder, 0o500);
  try {
    expect(now.of(HOME).forget()).toBe(false);
    expect(now.of(HOME).keepHeaders(null)).toBe(false);
    expect([now.of(HOME).token(), now.of(HOME).headers()]).toEqual([null, {}]);
  } finally {
    await fs.chmod(folder, 0o700);
  }
  expect(now.of(HOME).forget()).toBe(true);
  expect(await fs.readdir(folder)).toEqual([]);
});
