import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accessCommand } from "../src/access-command.ts";
import {
  type AccessStore,
  authorOf,
  checkPrincipalName,
  type Identity,
  openAccessStore,
  SESSION_MS,
} from "../src/access-store.ts";
import { newDocument } from "../src/new-document.ts";
import { catalogueProject } from "../src/project-folder.ts";

const DAY = 24 * 60 * 60_000;

let base: string;
let data: string;
let now: number;
let store: AccessStore;

beforeEach(async () => {
  base = await fs.realpath(await fs.mkdtemp(join(tmpdir(), "opendesign-access-")));
  data = join(base, "data");
  now = Date.UTC(2026, 0, 1);
  store = openAccessStore(data, { create: true, clock: () => now });
});
afterEach(async () => {
  store.close();
  await fs.rm(base, { recursive: true, force: true });
});

function identityOf(token: string): Identity {
  const identity = store.authenticate(token);
  if (identity === null) throw new Error("The token was refused.");
  return identity;
}

describe("credentials", () => {
  test("a token is good until it expires or is revoked, and no other is", () => {
    const agent = store.addPrincipal("agent", "claude");
    const project = store.addProject("Shop", join(base, "shop"));
    store.grant(agent.id, project.id, "write");
    const short = store.issue(agent.id, 1);
    const long = store.issue(agent.id, 30);
    const [first, second] = [identityOf(short.token), identityOf(long.token)];
    expect(first.principal).toEqual(agent);
    for (const wrong of ["", "od_agent_", short.token.slice(0, -1), `${short.token}x`]) {
      expect(store.authenticate(wrong)).toBeNull();
    }
    // An agent's cannot be given for a person's.
    expect(store.authenticate(short.token.replace("agent", "person"))).toBeNull();

    now += DAY;
    expect(store.authenticate(short.token)).toBeNull();
    // Who was let in with it is no longer either.
    expect(store.roleOf(first, project.id)).toBeNull();
    expect(store.roleOf(second, project.id)).toBe("write");
    expect(store.revoke(long.id)).toBe(true);
    expect(store.revoke(long.id)).toBe(false);
    expect(store.authenticate(long.token)).toBeNull();
    expect(store.roleOf(second, project.id)).toBeNull();
  });

  test("only the owner can read the file, and no secret is in it", async () => {
    const person = store.addPrincipal("person", "Ann");
    const { token } = store.issue(person.id, 1);
    const { secret } = store.openSession(identityOf(token));
    const names = (await fs.readdir(data)).filter((name) => name.startsWith("access.sqlite"));
    expect(names).toContain("access.sqlite");
    for (const name of names) {
      // oxlint-disable-next-line no-await-in-loop -- three small files
      const [stats, bytes] = [await fs.stat(join(data, name)), await fs.readFile(join(data, name))];
      expect(stats.mode & 0o077).toBe(0);
      for (const text of [token, token.slice("od_person_".length), secret]) {
        expect(bytes.includes(text)).toBe(false);
      }
    }
    expect((await fs.stat(data)).mode & 0o077).toBe(0);
  });

  test("a session ends by itself, with its credential, and when it is ended", () => {
    const person = store.addPrincipal("person", "Ann");
    const project = store.addProject("Shop", join(base, "shop"));
    store.grant(person.id, project.id, "read");
    const short = store.issue(person.id, 1);
    const long = store.issue(person.id, 30);
    const brief = store.openSession(identityOf(short.token));
    expect(brief.expiresAt).toBe(short.expiresAt);
    const { secret } = store.openSession(identityOf(long.token));
    const other = store.openSession(identityOf(long.token));
    const session = store.resumeSession(secret) as Identity;
    expect(store.roleOf(session, project.id)).toBe("read");
    // One is not a token, nor a token one.
    expect(store.authenticate(secret)).toBeNull();
    expect(store.resumeSession(long.token)).toBeNull();

    store.endSession(session);
    expect(store.resumeSession(secret)).toBeNull();
    expect(store.roleOf(session, project.id)).toBeNull();
    const still = store.resumeSession(other.secret) as Identity;
    expect(store.roleOf(still, project.id)).toBe("read");
    now += SESSION_MS;
    expect(store.resumeSession(other.secret)).toBeNull();
    expect(store.roleOf(still, project.id)).toBeNull();
    const last = store.openSession(identityOf(long.token));
    store.revoke(long.id);
    expect(store.resumeSession(last.secret)).toBeNull();
  });

  test("two of the same name are two, and none can take the name another signs with", () => {
    const [one, two] = [
      store.addPrincipal("agent", "claude"),
      store.addPrincipal("agent", "claude"),
    ];
    expect(authorOf(one)).not.toBe(authorOf(two));
    expect(checkPrincipalName("Claude Code 2")).toBeUndefined();
    for (const name of [authorOf(one), "", " a", "a ", "a\nb", "a`b", "x".repeat(61)]) {
      expect(checkPrincipalName(name)).toBeDefined();
    }
  });
});

describe("the catalogue", () => {
  test("rebuilt, it gives every design the ID it had, and no one an access", async () => {
    const folder = join(base, "shop");
    await fs.mkdir(join(folder, "sub"), { recursive: true });
    const write = (name: string) => fs.writeFile(join(folder, name), newDocument().text);
    await Promise.all(["one.opendesign", "sub/two.opendesign"].map(write));
    const project = store.addProject("Shop", folder);
    const other = store.addProject("Other", join(base, "other"));
    const agent = store.addPrincipal("agent", "claude");
    store.grant(agent.id, other.id, "write");
    const identity = identityOf(store.issue(agent.id, 1).token);
    expect(await catalogueProject(store, project)).toEqual({ added: 2, removed: 0 });
    const kept = store.documentId(project.id, "sub/two.opendesign");

    await fs.rm(join(folder, "one.opendesign"));
    await write("three.opendesign");
    const access = () => [store.projects(), store.grants(), store.credentials()];
    const before = access();
    expect(await catalogueProject(store, project)).toEqual({ added: 1, removed: 1 });
    expect(access()).toEqual(before);
    expect(store.roleOf(identity, project.id)).toBeNull();
    expect(store.documentPath(project.id, kept)).toBe("sub/two.opendesign");
    expect(store.knownDocument(project.id, "one.opendesign")).toBeUndefined();
    // An ID of one project says nothing in another.
    expect(store.documentPath(other.id, kept)).toBeUndefined();
  });

  test("a project added again is another one: the access to the first is not to it", () => {
    const agent = store.addPrincipal("agent", "claude");
    const identity = identityOf(store.issue(agent.id, 1).token);
    const first = store.addProject("Shop", join(base, "shop"));
    store.grant(agent.id, first.id, "write");
    store.removeProject(first.id);
    const second = store.addProject("Shop", join(base, "shop"));
    expect(second.id).not.toBe(first.id);
    expect(store.roleOf(identity, first.id)).toBeNull();
    expect(store.roleOf(identity, second.id)).toBeNull();
  });
});

async function run(...args: string[]) {
  const said: string[] = [];
  const code = await accessCommand([data, ...args], {
    say: (text) => said.push(text),
    fail: (text) => said.push(text),
  });
  return { code, text: said.join("\n") };
}

const idIn = (text: string) => /\(([0-9a-f]{16})/.exec(text)?.[1] ?? "";

describe("agentdesign access", () => {
  test("gives, shows and takes back an access", async () => {
    await fs.mkdir(join(base, "shop"));
    const project = idIn((await run("project", "add", "Shop", join(base, "shop"))).text);
    const [one, two] = [
      idIn((await run("agent", "add", "claude")).text),
      idIn((await run("agent", "add", "claude")).text),
    ];
    // Not a guess which of the two it is.
    expect(await run("grant", "claude", "Shop", "write")).toMatchObject({ code: 2 });
    expect(await run("grant", one, "Shop", "admin")).toMatchObject({ code: 2 });
    expect(await run("grant", one, "Shop", "write")).toMatchObject({ code: 0 });
    now = Date.now();
    const token = (await run("token", one, "--days", "1")).text.split("\n")[0] as string;
    const identity = identityOf(token);
    expect(store.roleOf(identity, project)).toBe("write");
    const { text } = await run("list");
    expect(text).toContain(`write Shop (${project})`);
    expect(text).toContain(`token ${identity.credentialId}`);
    expect(text).not.toContain(token);
    expect(await run("deny", one, "Shop")).toMatchObject({ code: 0 });
    expect(store.roleOf(identity, project)).toBeNull();
    expect(await run("revoke", identity.credentialId)).toMatchObject({ code: 0 });
    expect(store.authenticate(token)).toBeNull();
    expect(await run("remove", two)).toMatchObject({ code: 0 });
    expect(await run("project", "remove", "Shop")).toMatchObject({ code: 0 });
    expect(store.projects()).toEqual([]);
  });

  test("no project's folder holds another's, or the server's own", async () => {
    await fs.mkdir(join(base, "shop/inner"), { recursive: true });
    await fs.symlink(join(base, "shop/inner"), join(base, "link"));
    expect(await run("project", "add", "Shop", join(base, "shop"))).toMatchObject({ code: 0 });
    const refused = await Promise.all(
      ["shop", "shop/inner", "link", ".", "data", "none"].map((folder, i) =>
        run("project", "add", `Other ${i}`, join(base, folder)),
      ),
    );
    expect(refused.map(({ code }) => code)).toEqual(refused.map(() => 2));
    expect(store.projects()).toHaveLength(1);
  });

  test("a folder that is no data folder is said to be none, and stays as it is", async () => {
    const none = join(base, "none");
    const said: string[] = [];
    const out = { say: () => undefined, fail: (text: string) => void said.push(text) };
    expect(await accessCommand([none, "list"], out)).toBe(1);
    expect(said.join()).toContain("access.sqlite");
    expect(await fs.readdir(base)).toEqual(["data"]);
  });
});
