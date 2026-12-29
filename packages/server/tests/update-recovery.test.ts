// An update that touches what the version before wrote, then does not start, and an older backup put back
// (#19): the real command and the real server, on two projects with what they hold and who may reach them.
// systemd is made up, and so are the versions: each is this one, but for what a test has it do.
// `scripts/smoke-install.sh` has the real ones.

import { createSession, openDocument, SCHEMA_VERSION } from "@opendesign/core";
import { connectAgent } from "@opendesign/mcp/testing";
import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { startProxy } from "../../../scripts/proxy.ts";
import { type AccessStore, openAccessStore } from "../src/access-store.ts";
import { installedCommand } from "../src/installed-command.ts";
import type { InstalledSystem, Ran } from "../src/installed-system.ts";
import { newerData } from "../src/newer-data.ts";
import { type RunningRemoteService, serveRemote } from "../src/serve-remote.ts";
import { designWith, image } from "./library-fixtures.ts";
import { NO_RENDERS, output } from "./remote-fixtures.ts";

let base: string;
let home: string;
let data: string;
let proxy: Awaited<ReturnType<typeof startProxy>>;
let port: number;
let server: RunningRemoteService | undefined;
/** The version the server was started from. */
let serving: string | undefined;
/** What a version does in place of its `up`: `false`, and it does not start. */
let ups: Map<string, () => Promise<boolean> | boolean>;
/** What a version says it cannot read, in place of what this one would. */
let unread: Map<string, string | (() => Promise<string>)>;
/** Each program the command ran, with what it gave it. */
let ran: string[];
let seeded: Awaited<ReturnType<typeof seed>>;

const DESIGNS = ["designs/card", "designs/deep/list", "elsewhere/bank/card"];
const fileOf = (name: string) => join(base, `${name}.opendesign`);
const current = async () => (await fs.readlink(join(home, "current"))).replace("versions/", "");

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "agentdesign-recovery-")));
  home = join(base, ".agentdesign");
  data = join(home, "data");
  proxy = await startProxy();
  port = await freePort();
  [server, serving, ups, unread, ran] = [undefined, undefined, new Map(), new Map(), []];
  await Promise.all(["0.1.0", "0.2.0"].map(install));
  await fs.symlink("versions/0.1.0", join(home, "current"));
  seeded = await seed();
  expect((await run("0.1.0", "up", "--url", proxy.url, "--port", String(port))).code).toBe(0);
});
afterEach(async () => {
  await server?.close();
  await proxy.close();
  await fs.rm(base, { recursive: true, force: true });
});

async function install(version: string): Promise<void> {
  await fs.mkdir(join(home, "versions", version), { recursive: true });
  await fs.writeFile(join(home, "versions", version, "VERSION"), `${version}\n`);
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port: free } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return free;
}

function store<T>(use: (opened: AccessStore) => T): T {
  const opened = openAccessStore(data, { create: true });
  try {
    return use(opened);
  } finally {
    opened.close();
  }
}

/** Two projects, one out of the usual folder, with images, a comment, and an access of each kind. */
async function seed() {
  const photo = await image("photo.png");
  await Promise.all(
    ["designs/deep", "elsewhere/bank"].map((each) =>
      fs.mkdir(join(base, each), { recursive: true }),
    ),
  );
  const read = openDocument(designWith([photo.hash]));
  if (!read.ok) throw new Error(read.message);
  const session = createSession({ document: read.document, sessionSuffix: "c" });
  const comment = { nodeId: Object.keys(read.document.nodes)[0], text: "Is this the right photo?" };
  const added = session.execute("addComment", comment, { author: { kind: "human" }, time: 0 });
  if (!added.ok) throw new Error(added.message);
  const text = session.serialize();
  await Promise.all(DESIGNS.map((name) => fs.writeFile(fileOf(name), text)));
  const seeds = store((opened) => {
    const shop = opened.addProject("Shop", join(base, "designs")).id;
    const bank = opened.addProject("Bank", join(base, "elsewhere/bank")).id;
    const agent = opened.addPrincipal("agent", "claude").id;
    const person = opened.addPrincipal("person", "Ann").id;
    opened.grant(agent, shop, "write");
    opened.grant(agent, bank, "read");
    opened.grant(person, shop, "read");
    const [active, revoked, later] = [1, 2, 3].map(() => opened.issue(agent, 30));
    opened.revoke(revoked!.id);
    return { shop, bank, active: active!, revoked: revoked!, later: later! };
  });
  const assets = join(data, "projects", seeds.shop, "assets");
  await fs.mkdir(assets, { recursive: true });
  await fs.writeFile(join(assets, photo.hash), photo.bytes);
  return { ...seeds, photo: join(assets, photo.hash) };
}

/** The command of `version`, on this machine. */
async function run(version: string, ...args: string[]): Promise<{ code: number; text: string }> {
  let text = "";
  const say = (line: string) => void (text += `${line}\n`);
  const system: InstalledSystem = {
    home,
    release: join(home, "versions", version),
    user: { name: "ann", home: base, root: false },
    units: join(base, ".config/systemd/user"),
    run: (command, given) => answer(command, given),
    say,
    fail: say,
    checkBrowser: () => Promise.resolve(undefined),
    sandboxRestricted: () => false,
    listens: () => Promise.resolve(false),
    serves: () => Promise.resolve(server !== undefined),
    reaches: () => Promise.resolve(server === undefined ? "no" : "yes"),
  };
  return { code: await installedCommand(args, system), text };
}

const said = (code: number, out = ""): Ran => ({ code, out, err: "" });
async function answer(command: string, args: readonly string[]): Promise<Ran> {
  ran.push([command, ...args].join(" "));
  if (command.endsWith("/agentdesign")) {
    const version = command.includes("/current/") ? await current() : command.split("/").at(-2)!;
    const instead = args[0] === "up" ? ups.get(version) : undefined;
    if (instead !== undefined && !(await instead())) return said(1);
    const told = args[0] === "check-data" ? unread.get(version) : undefined;
    if (told !== undefined) return said(0, typeof told === "string" ? told : await told());
    const { code, text } = await run(version, ...args);
    return said(code, text);
  }
  if (command === "loginctl") return said(0, "Linger=yes\n");
  if (command !== "systemctl") return said(0);
  const [, verb] = args;
  if (verb === "is-active") return said(server === undefined ? 3 : 0);
  if (verb === "restart" || verb === "stop") {
    await server?.close();
    server = undefined;
  }
  if (verb === "restart") {
    const started = await serveRemote({ data, urls: [proxy.url], port, renderer: NO_RENDERS });
    if (!started.ok) return said(1);
    server = started;
    proxy.to(port);
    serving = await current();
  }
  return said(0);
}

/** The lines of `one` that `other` has not. */
const only = (one: string, other: string) =>
  one.split("\n").filter((line) => !other.split("\n").includes(line));

/** The bytes of all that is a person's work. */
const work = () =>
  Promise.all([...DESIGNS.map(fileOf), seeded.photo].map((path) => fs.readFile(path, "utf8")));

/** Whether the server lets `token` in, and what it then reads of the design of `project`. */
async function reads(project: string, token: string): Promise<{ files: number; comments: string }> {
  const agent = await connectAgent(`${proxy.url}/projects/${project}/mcp`, "claude", {
    authorization: `Bearer ${token}`,
  });
  try {
    const { files } = output(await agent.call("list_files")) as { files: { path: string }[] };
    const file = files[0]!.path;
    output(await agent.call("open_file", { path: file }));
    const comments = JSON.stringify(output(await agent.call("get_comments", { file })));
    return { files: files.length, comments };
  } finally {
    await agent.close();
  }
}
const status = async (token: string) =>
  (
    await fetch(`${proxy.url}/projects/${seeded.shop}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body: "{}",
    })
  ).status;

/** All of it is there, for those who may, and for no one else. */
async function allIsWell(): Promise<void> {
  const shop = await reads(seeded.shop, seeded.active.token);
  expect(shop.files).toBe(2);
  expect(shop.comments).toContain("Is this the right photo?");
  expect((await reads(seeded.bank, seeded.active.token)).files).toBe(1);
  expect(await status(seeded.revoked.token)).toBe(401);
}

/** What an update does to the tables that an older version still opens, as the codes were added. */
function addTable(): boolean {
  const db = new DatabaseSync(join(data, "access.sqlite"));
  db.exec(
    "CREATE TABLE IF NOT EXISTS later (id TEXT PRIMARY KEY) STRICT; INSERT INTO later VALUES ('1')",
  );
  db.close();
  return false;
}
/** What it does to those that an older version does not. */
function newTables(): boolean {
  const db = new DatabaseSync(join(data, "access.sqlite"));
  db.exec("PRAGMA user_version = 2");
  db.close();
  return false;
}
const replaced = (text: string, from: string, to: string) => {
  if (text.split(from).length !== 2) throw new Error(`Not there once: ${from}`);
  return text.replace(from, to);
};
/** This code as a version to come, that changes the tables of an older one each time it opens them. */
async function nextVersion() {
  const entry = join(import.meta.dir, "../src/newer-data.ts");
  const built = await Bun.build({
    entrypoints: [entry, join(import.meta.dir, "../src/access-store.ts")],
    outdir: join(base, "next"),
    target: "node",
    plugins: [
      {
        name: "next",
        setup(build) {
          build.onLoad({ filter: /[\\/]access-store\.ts$/ }, async ({ path }) => {
            const next = replaced(
              await Bun.file(path).text(),
              "const TABLES_VERSION = 1;",
              "const TABLES_VERSION = 2;",
            );
            const migrates = 'if (version() === 1) db.exec("PRAGMA user_version = 2");\n';
            const refuses = "if (version() !== TABLES_VERSION) {";
            return { loader: "ts", contents: replaced(next, refuses, migrates + refuses) };
          });
        },
      },
    ],
  });
  if (!built.success) throw new AggregateError(built.logs);
  const load = (name: string) => import(join(base, "next", `${name}.js`));
  return {
    newerData: (await load("newer-data")).newerData as typeof newerData,
    openAccessStore: (await load("access-store")).openAccessStore as typeof openAccessStore,
  };
}
const tablesVersion = () => {
  const db = new DatabaseSync(join(data, "access.sqlite"));
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  db.close();
  return version;
};
/** Writes a design in a format to come. */
async function newFormat(name: string): Promise<boolean> {
  const design = JSON.parse(await fs.readFile(fileOf(name), "utf8")) as object;
  await fs.writeFile(fileOf(name), JSON.stringify({ ...design, schema: SCHEMA_VERSION + 1 }));
  return false;
}

test("an update that starts keeps the designs, the images, the comments, the accesses and what was revoked", async () => {
  await allIsWell();
  const before = await work();
  expect((await run("0.1.0", "update", "0.2.0")).code).toBe(0);
  expect(serving).toBe("0.2.0");
  expect(await work()).toEqual(before);
  await allIsWell();
});

test("one that fails once it touched the accesses goes back, and loses nothing", async () => {
  const before = await work();
  ups.set("0.2.0", addTable);
  // Revoked just before: the way back is no way in.
  store((opened) => opened.revoke(seeded.later.id));
  const { code, text } = await run("0.1.0", "update", "0.2.0");
  expect(code).toBe(1);
  expect(text).toContain("0.1.0 runs again");
  expect([serving, await current()]).toEqual(["0.1.0", "0.1.0"]);
  expect(await work()).toEqual(before);
  await allIsWell();
  expect(await status(seeded.later.token)).toBe(401);
});

test("one that fails once it wrote what the version before cannot read serves nothing, and says how to go on", async () => {
  ups.set("0.2.0", () => newFormat("elsewhere/bank/card"));
  const { code, text } = await run("0.1.0", "update", "0.2.0");
  expect(code).toBe(1);
  expect(text).toContain(
    `0.1.0 does not read what it wrote:\n  ${fileOf("elsewhere/bank/card")}\n`,
  );
  expect(text).toContain("The server is stopped, and nothing was removed");
  expect(text).toContain("#put-a-backup-back");
  expect(text).toContain(`${home}/versions/0.1.0/agentdesign update 0.1.0`);
  expect(server).toBeUndefined();
  // The version that wrote it keeps it: the older one is not what starts with the machine.
  expect(await current()).toBe("0.2.0");
  // Asked to go back before the backup is there, it does not either.
  unread.set("0.2.0", '{"newer":[]}');
  const again = await run("0.1.0", "update", "0.1.0");
  expect(again.text).toContain("0.1.0 does not read what a newer version wrote");
  expect([server, await current()]).toEqual([undefined, "0.2.0"]);
});

test("an older backup is put back offline, and what was revoked since is revoked again before anyone comes in", async () => {
  // The backup, with the server stopped as the guide has it.
  await answer("systemctl", ["--user", "stop"]);
  const backup = join(base, "backup");
  await fs.cp(data, join(backup, "data"), { recursive: true });
  await fs.cp(join(base, "designs"), join(backup, "designs"), { recursive: true });
  await fs.cp(join(base, "elsewhere"), join(backup, "elsewhere"), { recursive: true });
  const before = await work();
  await answer("systemctl", ["--user", "restart"]);

  await run("0.1.0", "access", "revoke", seeded.later.id);
  await run("0.1.0", "access", "deny", "claude", "Bank");
  const listed = (await run("0.1.0", "access", "list")).text;
  ups.set("0.2.0", newTables);
  const failed = await run("0.1.0", "update", "0.2.0");
  expect(failed.text).toContain(`  ${join(data, "access.sqlite")}\n`);
  expect(server).toBeUndefined();
  // The older version cannot say who had an access any more: the list was made before.
  expect((await run("0.1.0", "access", "list")).code).toBe(1);

  await fs.rename(data, join(base, "data.before"));
  await fs.cp(join(backup, "data"), data, { recursive: true });
  const back = (await run("0.1.0", "access", "list")).text;
  // What the comparison of the guide shows: the token to revoke, and the project to deny.
  expect(only(listed, back)).toEqual([expect.stringContaining(`token ${seeded.later.id}`)]);
  expect(only(back, listed)).toEqual([
    expect.stringContaining(`read Bank (${seeded.bank})`),
    expect.stringContaining(`token ${seeded.later.id}`),
  ]);
  await run("0.1.0", "access", "revoke", seeded.later.id);
  await run("0.1.0", "access", "deny", "claude", "Bank");
  expect((await run("0.1.0", "access", "list")).text).toBe(listed);

  expect(server).toBeUndefined();
  expect((await run("0.1.0", "update", "0.1.0")).code).toBe(0);
  expect(serving).toBe("0.1.0");
  expect(await work()).toEqual(before);
  expect((await reads(seeded.shop, seeded.active.token)).comments).toContain("the right photo?");
  expect(await status(seeded.later.token)).toBe(401);
  expect(await status(seeded.revoked.token)).toBe(401);
});

test("a newer version that changes the tables it opens leaves alone those of a backup put back", async () => {
  const next = await nextVersion();
  const asked: unknown[] = [];
  unread.set("0.2.0", async () => {
    const newer = await next.newerData(data);
    asked.push(tablesVersion());
    return JSON.stringify({ newer });
  });
  await answer("systemctl", ["--user", "stop"]);
  const backup = join(base, "backup");
  await fs.cp(data, backup, { recursive: true });
  await answer("systemctl", ["--user", "restart"]);
  ups.set("0.2.0", () => {
    next.openAccessStore(data).close();
    return false;
  });
  expect((await run("0.1.0", "update", "0.2.0")).text).toContain("The server is stopped");
  expect(tablesVersion()).toBe(2);

  await fs.rm(data, { recursive: true });
  await fs.cp(backup, data, { recursive: true });
  // `current` still leads to 0.2.0, which is asked first what it does not read.
  expect(await run("0.1.0", "update", "0.1.0")).toMatchObject({ code: 0 });
  // Before the update, and before the way back: neither time was it changed by being asked.
  expect(asked).toEqual([1, 1]);
  expect([serving, tablesVersion()]).toEqual(["0.1.0", 1]);
  await allIsWell();
});

test("a version that says it cannot read what is there is not gone back to", async () => {
  const before = await work();
  // 0.2.0 stands for an older one here.
  unread.set("0.2.0", JSON.stringify({ newer: [fileOf("designs/card")] }));
  const refused = await run("0.1.0", "update", "0.2.0");
  expect(refused.code).toBe(1);
  expect(refused.text).toContain("0.2.0 does not read what a newer version wrote");
  expect(refused.text).toContain("0.1.0 stays");
  unread.set("0.2.0", "Unknown command");
  expect((await run("0.1.0", "update", "0.2.0")).text).toContain("does not say whether");
  expect([serving, await current()]).toEqual(["0.1.0", "0.1.0"]);
  expect(await work()).toEqual(before);
});

test("only what is newer is told, not what is damaged, and nothing is written to know it", async () => {
  expect(await newerData(join(base, "none"))).toEqual([]);
  expect(await newerData(data)).toEqual([]);
  await fs.writeFile(fileOf("designs/broken"), "{");
  await newFormat("designs/deep/list");
  expect(await newerData(data)).toEqual([fileOf("designs/deep/list")]);
  newTables();
  expect(await newerData(data)).toEqual([join(data, "access.sqlite")]);
});

test("the accesses of an older version are left as they are when only looked at", async () => {
  await answer("systemctl", ["--user", "stop"]);
  const tables = () => {
    const db = new DatabaseSync(join(data, "access.sqlite"));
    const found = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
    db.close();
    return found.map(({ name }) => name);
  };
  const db = new DatabaseSync(join(data, "access.sqlite"));
  db.exec("DROP TABLE invitations");
  db.close();
  const before = tables();
  expect(await newerData(data)).toEqual([]);
  expect(tables()).toEqual(before);
});

test.skipIf(process.getuid?.() === 0).each(["access.sqlite", "."])(
  "with %s of the data unreadable, an update stops before anything, and the server that works goes on",
  async (name) => {
    let fetched = 0;
    const mirror = Bun.serve({
      port: 0,
      fetch() {
        fetched++;
        return new Response("exit 1");
      },
    });
    const former = process.env.AGENTDESIGN_RELEASES_URL;
    process.env.AGENTDESIGN_RELEASES_URL = mirror.url.origin;
    const path = join(data, name);
    const { mode } = await fs.stat(path);
    ups.set("0.2.0", () => false);
    // Open before, as one that people work in is.
    await allIsWell();
    ran = [];
    try {
      await fs.chmod(path, 0);
      for (const version of [["0.2.0"], []]) {
        // oxlint-disable-next-line no-await-in-loop -- one after the other, on one server
        const { code, text } = await run("0.1.0", "update", ...version);
        expect(code).toBe(1);
        expect(text).toContain(join(data, "access.sqlite"));
        expect(text).toContain("Nothing was downloaded or changed");
        expect(text).toContain("chmod");
      }
      // No `systemctl stop`, no `up`, and no version asked for or switched to.
      expect([ran, fetched]).toEqual([[], 0]);
      expect([serving, await current()]).toEqual(["0.1.0", "0.1.0"]);
      expect((await reads(seeded.shop, seeded.active.token)).files).toBe(2);
      expect(await status(seeded.revoked.token)).toBe(401);
    } finally {
      await fs.chmod(path, mode);
      await mirror.stop(true);
      if (former === undefined) delete process.env.AGENTDESIGN_RELEASES_URL;
      else process.env.AGENTDESIGN_RELEASES_URL = former;
    }
    ups.clear();
    expect((await run("0.1.0", "update", "0.2.0")).code).toBe(0);
    await allIsWell();
  },
);

test.skipIf(process.getuid?.() === 0).each(["designs/deep/list.opendesign", "designs/deep"])(
  "an update that fails and leaves %s unreadable is not gone back on: what is in it is not known",
  async (name) => {
    const path = join(base, name);
    ups.set("0.2.0", async () => {
      await newFormat("designs/deep/list");
      await fs.chmod(path, 0);
      return false;
    });
    const { text } = await run("0.1.0", "update", "0.2.0");
    await fs.chmod(path, 0o700);
    expect(text).toContain(path);
    expect(text).toContain("The server is stopped");
    expect([server, await current()]).toEqual([undefined, "0.2.0"]);
  },
);
