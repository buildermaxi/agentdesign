// What is published is looked at as anyone gets it: a mirror stands for GitHub, with archives made up.

import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Check, filesOf, IMAGES, reportOf, verifyRelease } from "./verify-release.ts";

let folder: string;
let mirror: Bun.Server<undefined>;
/** What is at each path of the mirror, and what was asked of it. */
let files: Map<string, Uint8Array>;
let asked: { path: string; authorization: string | null }[];
/** What a path answers first, before what is there. */
let first: Map<string, number[]>;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), "agentdesign-verify-"));
  [files, asked, first] = [new Map(), [], new Map()];
  mirror = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const { pathname: path } = new URL(request.url);
      asked.push({ path, authorization: request.headers.get("authorization") });
      const status = first.get(path)?.shift();
      if (status !== undefined) return new Response("", { status });
      const file = files.get(path);
      return file === undefined ? new Response("", { status: 404 }) : new Response(file);
    },
  });
});
afterEach(async () => {
  await mirror.stop(true);
  await rm(folder, { recursive: true, force: true });
});

const bytesOf = (text: string) => new TextEncoder().encode(text);
const sha256 = (bytes: Uint8Array) => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

type Made = { says?: string; programs?: string; machine?: number };
/** An archive with what is looked at, and no more. */
async function archive(
  arch: "x64" | "arm64",
  version: string,
  made: Made = {},
): Promise<Uint8Array> {
  const name = `agentdesign-linux-${arch}`;
  const at = join(await mkdtemp(join(folder, "made-")), name);
  await mkdir(at);
  const node = new Uint8Array(64);
  node.set([0x7f, 0x45, 0x4c, 0x46]);
  node[18] = made.machine ?? (arch === "x64" ? 0x3e : 0xb7);
  await Promise.all([
    Bun.write(join(at, "node"), node),
    Bun.write(join(at, "VERSION"), `${made.says ?? version}\n`),
    ...["serve.mjs", "mcp.mjs"].map((each) =>
      Bun.write(join(at, each), `var build = "${made.programs ?? version}";`),
    ),
  ]);
  const tar = Bun.spawnSync(["tar", "-cz", "-C", join(at, ".."), name]);
  return new Uint8Array(tar.stdout);
}

/** Publishes `version` on the mirror, as `latest` too when asked. */
async function publish(version: string, { latest = true, x64 = {} as Made } = {}): Promise<void> {
  const release: [string, Uint8Array][] = [
    ["install.sh", bytesOf(`# ${version}`)],
    ["agentdesign-linux-x64.tar.gz", await archive("x64", version, x64)],
    ["agentdesign-linux-arm64.tar.gz", await archive("arm64", version)],
    ...filesOf(version)
      .filter((name) => IMAGES.includes(name))
      .map((name): [string, Uint8Array] => [name, bytesOf(name)]),
  ];
  const sums = release.map(([name, bytes]) => `${sha256(bytes)}  ${name}\n`).join("");
  for (const [name, bytes] of [...release, ["SHA256SUMS", bytesOf(sums)] as const]) {
    files.set(`/download/v${version}/${name}`, bytes);
    if (latest) files.set(`/latest/download/${name}`, bytes);
  }
}

async function verify(version: string, attempts = 2) {
  const checks = await verifyRelease({
    version,
    releases: mirror.url.origin,
    folder: await mkdtemp(join(folder, "work-")),
    attempts,
    waitMs: 1,
  });
  const that = (ok: boolean | null) => checks.filter((check) => check.ok === ok);
  return { checks, failed: that(false), left: that(null) };
}
const told = (checks: readonly Check[]) =>
  checks.map(({ what, detail }) => `${what}: ${detail}`).join("\n");

test("a release that is whole passes, asked for with no credential", async () => {
  await publish("0.2.0");
  const { checks, failed, left } = await verify("0.2.0");
  expect([failed, left]).toEqual([[], []]);
  expect(told(checks)).toContain("the arm64 archive is 0.2.0, for arm64");
  expect(asked.length).toBeGreaterThan(5);
  expect(asked.every(({ authorization }) => authorization === null)).toBe(true);
  const report = reportOf("0.2.0", checks, false);
  expect(report).toContain("all is well");
  expect(report).toContain("Not run on this machine: x64, arm64.");
});

test("the app for a Mac is looked at from 0.3.0 on, as the other files are", async () => {
  await publish("0.3.0");
  const { checks, failed, left } = await verify("0.3.0");
  expect([failed, left]).toEqual([[], []]);
  for (const name of IMAGES) expect(told(checks)).toContain(`${name} is public, and the one of`);
  files.set("/download/v0.3.0/AgentDesign-macos-x64.dmg", bytesOf("another"));
  files.delete("/download/v0.3.0/AgentDesign-macos-arm64.dmg");
  const { failed: wrong } = await verify("0.3.0", 1);
  expect(wrong).toHaveLength(2);
  expect(told(wrong)).toContain("gh release upload v0.3.0 AgentDesign-macos-arm64.dmg");
});

test("what repairs a release is where its own run left it", async () => {
  for (const version of ["0.2.0", "0.3.0"]) {
    // oxlint-disable-next-line no-await-in-loop -- one server of releases
    await publish(version);
    files.delete(`/download/v${version}/SHA256SUMS`);
  }
  expect(told((await verify("0.2.0", 1)).failed)).toContain("from its artifact `release`.");
  expect(told((await verify("0.3.0", 1)).failed)).toContain("`sums` has SHA256SUMS");
});

test("a file that is missing is asked for so many times, and what needs it is no pass", async () => {
  await publish("0.2.0");
  const path = "/download/v0.2.0/agentdesign-linux-arm64.tar.gz";
  files.delete(path);
  const { failed, left, checks } = await verify("0.2.0", 3);
  expect(asked.filter((each) => each.path === path)).toHaveLength(3);
  expect(told(failed)).toContain("answered 404, asked 3 times at most");
  expect(told(failed)).toContain("gh release upload v0.2.0 agentdesign-linux-arm64.tar.gz");
  expect(left.map(({ what }) => what)).toEqual(["the arm64 archive is 0.2.0, for arm64"]);
  expect(reportOf("0.2.0", checks, true)).toContain("1 to repair, 1 not checked");
});

test("one that comes late is waited for, and a refusal is not asked again", async () => {
  await publish("0.2.0");
  first.set("/download/v0.2.0/SHA256SUMS", [404, 503]);
  first.set("/latest/download/SHA256SUMS", [404]);
  expect((await verify("0.2.0", 3)).failed).toEqual([]);
  first.set("/download/v0.2.0/install.sh", [403]);
  asked = [];
  expect(told((await verify("0.2.0", 3)).failed)).toContain("answered 403");
  expect(asked.filter(({ path }) => path === "/download/v0.2.0/install.sh")).toHaveLength(1);
});

test("with no release at all, all of it is said, and nothing passes", async () => {
  const { checks, failed } = await verify("0.2.0");
  expect(failed).toHaveLength(4);
  expect(checks.filter(({ ok }) => ok === true)).toEqual([]);
});

test("`latest` that still leads to the version before is said, with what repairs it", async () => {
  await publish("0.1.0");
  await publish("0.2.0", { latest: false });
  const { failed } = await verify("0.2.0");
  expect(failed).toHaveLength(1);
  expect(told(failed)).toContain("leads to the files of another version");
  expect(told(failed)).toContain("gh release edit v0.2.0 --latest");
});

test("a prerelease is not what `latest` gives, with a stable version there or none", async () => {
  await publish("0.3.0-rc.1", { latest: false });
  expect((await verify("0.3.0-rc.1")).failed).toEqual([]);
  await publish("0.2.0");
  expect((await verify("0.3.0-rc.1")).failed).toEqual([]);
  await publish("0.3.0-rc.1");
  expect(told((await verify("0.3.0-rc.1")).failed)).toContain("--latest=false");
  // An answer that says nothing is asked again, and is no pass when it stays so.
  const path = "/latest/download/SHA256SUMS";
  first.set(path, [503]);
  expect(told((await verify("0.3.0-rc.1")).failed)).toContain("--latest=false");
  first.set(path, [503, 503]);
  const unknown = await verify("0.3.0-rc.1");
  expect(told(unknown.left)).toContain("answered 503");
  const report = reportOf("0.3.0-rc.1", unknown.checks, false);
  expect(report).toContain("1 not checked");
  expect(report).not.toContain("all is well");
});

test("an archive that is damaged is not looked into", async () => {
  await publish("0.2.0");
  files.set("/download/v0.2.0/agentdesign-linux-x64.tar.gz", bytesOf("damaged"));
  const { failed, left } = await verify("0.2.0");
  expect(told(failed)).toMatch(/agentdesign-linux-x64\.tar\.gz is public.*Its hash is/);
  expect(left.map(({ what }) => what)).toEqual(["the x64 archive is 0.2.0, for x64"]);
});

test.each([
  [{ says: "0.1.0" }, "It says it is 0.1.0"],
  [{ programs: "0.1.0" }, "serve.mjs, mcp.mjs of it say another version"],
  [{ machine: 0xb7 }, "Its Node is for another processor"],
])("an archive that is not what it is published as is said: %p", async (x64, why) => {
  await publish("0.2.0", { x64 });
  const { failed } = await verify("0.2.0");
  expect(failed).toHaveLength(1);
  expect(told(failed)).toContain(why);
});
