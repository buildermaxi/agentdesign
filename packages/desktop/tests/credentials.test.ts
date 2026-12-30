import { lookAtServer } from "@opendesign/server";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCredentials } from "../src/credentials.ts";
import { createPlacesStore } from "../src/places-store.ts";
import { NO_MARK } from "./fake-store.ts";

const HOME = "https://design.example.com";
const LAB = "https://lab.example.com";

let folder: string;
beforeEach(async () => {
  folder = await fs.mkdtemp(join(tmpdir(), "opendesign-credentials-"));
});
afterEach(() => fs.rm(folder, { recursive: true, force: true }));

const start = (safe = true) =>
  createCredentials({
    tokens: join(folder, "servers.json"),
    serviceTokens: join(folder, "server-headers.json"),
    vault: {
      safe,
      encryptString: (text) => Buffer.from([...text].toReversed().join("")),
      decryptString: (bytes) => [...bytes.toString()].toReversed().join(""),
    },
  });

/**
 * The files 0.2.0 wrote with this vault for one server behind Cloudflare Access, byte for byte, but for
 * its address: signed in with `od_person_1`, the service token `an-id.access` with `a-secret`.
 */
async function writeFormer(origin: string): Promise<void> {
  const projects = [{ id: "5a0b", name: "Shop", writes: true }];
  const places = { servers: [{ origin, projects }], last: null };
  const headers =
    "dGVyY2VzLWEgOnRlcmNlcy10bmVpbGMtc3NlY2NhLWZjCnNzZWNjYS5kaS1uYSA6ZGktdG5laWxjLXNzZWNjYS1mYw==";
  await fs.writeFile(join(folder, "places.json"), JSON.stringify(places, null, 2));
  await fs.writeFile(
    join(folder, "servers.json"),
    JSON.stringify({ [origin]: "MV9ub3NyZXBfZG8=" }),
  );
  await fs.writeFile(join(folder, "server-headers.json"), JSON.stringify({ [origin]: headers }));
}

test("the app of 0.2.0 updated keeps its server and access, and loses the service token", async () => {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    const signedIn = req.headers.authorization === "Bearer od_person_1";
    const body = signedIn
      ? { id: "a1", name: "Ann", expiresAt: "2027-03-28T12:00:00.000Z", projects: [] }
      : { jsonrpc: "2.0", error: { code: -32000, message: "Not signed in." }, id: null };
    res.writeHead(signedIn ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await writeFormer(origin);
  try {
    const { of } = start();
    expect((await fs.readdir(folder)).toSorted()).toEqual(["places.json", "servers.json"]);
    const places = createPlacesStore(join(folder, "places.json"));
    expect(places.servers).toEqual([
      { origin, projects: [{ id: "5a0b", name: "Shop", writes: true }], ...NO_MARK },
    ]);
    expect(of(origin).read()).toBe("od_person_1");
    expect(await lookAtServer(origin, of(origin).read)).toMatchObject({
      ok: true,
      account: { name: "Ann" },
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
  expect(seen.map(({ authorization }) => authorization)).toEqual([undefined, "Bearer od_person_1"]);
  expect(JSON.stringify(seen)).not.toMatch(/cf-access|a-secret|an-id/);
});

test("a service token that cannot be deleted stops nothing, and goes at the next start", async () => {
  await writeFormer(HOME);
  await fs.chmod(folder, 0o500);
  try {
    expect(start().of(HOME).read()).toBe("od_person_1");
  } finally {
    await fs.chmod(folder, 0o700);
  }
  start();
  expect((await fs.readdir(folder)).toSorted()).toEqual(["places.json", "servers.json"]);
});

test("the token of a server is kept for it alone, encrypted", async () => {
  start().of(HOME).keep("od_person_1");
  expect(await fs.readFile(join(folder, "servers.json"), "utf8")).not.toContain("od_person_1");
  const next = start();
  expect([next.of(HOME).read(), next.of(LAB).read()]).toEqual(["od_person_1", null]);
});

test("a server forgotten leaves nothing, on the disk nor here", async () => {
  const now = start();
  now.of(HOME).keep("od_person_1");
  expect(now.of(HOME).forget()).toBe(true);
  expect(await fs.readdir(folder)).toEqual([]);
  expect(now.of(HOME).read()).toBeNull();
});

test("with no safe place, a token lasts as long as the app, and nothing is written", async () => {
  const now = start(false);
  expect(now.kept).toBe(false);
  now.of(HOME).keep("od_person_1");
  expect(now.of(HOME).read()).toBe("od_person_1");
  expect(await fs.readdir(folder)).toEqual([]);
  expect(start(false).of(HOME).read()).toBeNull();
});

test("a file that cannot be read is not one with nothing in it", async () => {
  const now = start();
  now.of(HOME).keep("od_person_1");
  const file = join(folder, "servers.json");
  await fs.chmod(file, 0o200);
  try {
    expect(now.of(HOME).forget()).toBe(false);
    // Nor written over: it may hold the tokens of other servers.
    now.of("https://other.example.com").keep("od_person_2");
  } finally {
    await fs.chmod(file, 0o600);
  }
  expect(start().of(HOME).read()).toBe("od_person_1");
  expect(now.of(HOME).forget()).toBe(true);
  expect(await fs.readdir(folder)).toEqual([]);
});

test("a damaged file keeps no server in the list: it goes, whatever it held", async () => {
  start().of(HOME).keep("od_person_1");
  await fs.writeFile(join(folder, "servers.json"), '{"https://');
  expect(start().of(HOME).forget()).toBe(true);
  expect(await fs.readdir(folder)).toEqual([]);
});

test("what cannot be taken off the disk is told, and is not read again", async () => {
  const now = start();
  now.of(HOME).keep("od_person_1");
  await fs.chmod(folder, 0o500);
  try {
    expect(now.of(HOME).forget()).toBe(false);
    expect(now.of(HOME).read()).toBeNull();
  } finally {
    await fs.chmod(folder, 0o700);
  }
  expect(now.of(HOME).forget()).toBe(true);
  expect(await fs.readdir(folder)).toEqual([]);
});
