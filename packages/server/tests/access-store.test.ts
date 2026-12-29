import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readCode } from "@opendesign/core";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { accessCommand } from "../src/access-command.ts";
import {
  type AccessStore,
  authorOf,
  checkPrincipalName,
  type Identity,
  INVITATION_MS,
  openAccessStore,
  RETRY_MS,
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

function invited(lasts = { lifeMs: INVITATION_MS, days: 30 }) {
  const person = store.addPrincipal("person", "Ann");
  const project = store.addProject("Shop", join(base, "shop"));
  store.grant(person.id, project.id, "write");
  return { person, project, ...store.invite(person.id, project.id, lasts) };
}
const reason = (result: ReturnType<AccessStore["accept"] | AccessStore["invitation"]>) =>
  result.ok ? "ok" : result.reason;

describe("invitations", () => {
  const MINUTE = 60_000;
  const ATTEMPT = "a".repeat(43);

  test("a code gives one device, once, however often it was looked at", () => {
    const { person, project, code, expiresAt } = invited();
    expect(readCode(code)).toBe(code);
    expect(expiresAt).toBe(now + 5 * MINUTE);
    const view = { ok: true, invited: { principal: person, project, role: "write", expiresAt } };
    expect([store.invitation(code), store.invitation(code)]).toEqual([view, view] as never);
    expect(store.credentials()).toEqual([]);
    // It is no credential itself.
    expect(store.authenticate(code)).toBeNull();
    expect(store.resumeSession(code)).toBeNull();

    const accepted = store.accept(code, ATTEMPT, "app");
    if (!accepted.ok) throw new Error(accepted.reason);
    expect(identityOf(accepted.token)).toEqual(accepted.identity);
    expect(store.roleOf(accepted.identity, project.id)).toBe("write");
    expect(store.credentials()).toMatchObject([{ device: "app", expiresAt: now + 30 * DAY }]);
    expect(store.invitations()).toEqual([]);
    expect([
      reason(store.invitation(code)),
      reason(store.accept(code, "b".repeat(43), "app")),
      reason(store.accept(code, null, "browser")),
    ]).toEqual(["used", "used", "used"]);
    expect(store.credentials()).toHaveLength(1);
  });

  test("the client that used it gets the same device again, for a while", () => {
    const { project, person, code } = invited();
    const first = store.accept(code, ATTEMPT, "app");
    now += RETRY_MS - 1;
    expect(store.accept(code, ATTEMPT, "app")).toEqual(first);
    store.grant(person.id, project.id, null);
    expect(reason(store.accept(code, ATTEMPT, "app"))).toBe("no-access");
    store.grant(person.id, project.id, "read");
    now += 1;
    expect(reason(store.accept(code, ATTEMPT, "app"))).toBe("used");
    expect(store.credentials()).toHaveLength(1);
  });

  test("what it gave a browser is given to no program, nor the other way", () => {
    const { person, project, code } = invited();
    const lasts = { lifeMs: INVITATION_MS, days: 30 };
    const other = store.invite(person.id, project.id, lasts).code;
    expect(store.accept(code, ATTEMPT, "browser").ok).toBe(true);
    expect(reason(store.accept(code, ATTEMPT, "app"))).toBe("used");
    expect(store.accept(other, ATTEMPT, "app").ok).toBe(true);
    expect(reason(store.accept(other, ATTEMPT, "browser"))).toBe("used");
    expect(store.accept(code, ATTEMPT, "browser").ok).toBe(true);
  });

  test("a device revoked is given back to no one, and the others go on", () => {
    const { person, project, code } = invited();
    const lasts = { lifeMs: INVITATION_MS, days: 30 };
    const other = store.accept(store.invite(person.id, project.id, lasts).code, ATTEMPT, "app");
    const one = store.accept(code, ATTEMPT, "app");
    if (!one.ok || !other.ok) throw new Error("A code was refused.");
    // The same attempt with another code is another device.
    expect(one.token).not.toBe(other.token);
    expect(store.revoke(one.identity.credentialId)).toBe(true);
    expect(reason(store.accept(code, ATTEMPT, "app"))).toBe("revoked");
    expect(store.roleOf(one.identity, project.id)).toBeNull();
    expect(store.roleOf(other.identity, project.id)).toBe("write");
  });

  test("one taken back after it was used takes back the device it gave", () => {
    const { person, project, id, code } = invited();
    const lasts = { lifeMs: INVITATION_MS, days: 30 };
    const other = store.accept(store.invite(person.id, project.id, lasts).code, ATTEMPT, "app");
    const one = store.accept(code, ATTEMPT, "browser");
    if (!one.ok || !other.ok) throw new Error("A code was refused.");
    // Long after the code ended, too.
    now += DAY;
    expect(store.revoke(id)).toBe(true);
    expect(store.roleOf(one.identity, project.id)).toBeNull();
    expect(store.roleOf(other.identity, project.id)).toBe("write");
    expect(store.revoke(id)).toBe(false);
  });

  test("one that expired, was revoked, or leads nowhere any more gives nothing", () => {
    const { person, project, id, code } = invited();
    const again = () => store.invite(person.id, project.id, { lifeMs: 2 * MINUTE, days: 1 });
    const [late, homeless] = [again(), again()];
    expect(
      store
        .invitations()
        .map((each) => each.id)
        .toSorted(),
    ).toEqual([id, late.id, homeless.id].toSorted());
    expect(store.revoke(id)).toBe(true);
    expect(store.revoke(id)).toBe(false);
    expect(reason(store.accept(code, ATTEMPT, "app"))).toBe("revoked");
    expect(reason(store.accept("0".repeat(12), ATTEMPT, "app"))).toBe("unknown");

    // Its access goes and comes back: the code was not used in between.
    store.grant(person.id, project.id, null);
    expect(reason(store.accept(homeless.code, ATTEMPT, "app"))).toBe("no-access");
    store.grant(person.id, project.id, "read");
    expect(store.invitation(homeless.code)).toMatchObject({ invited: { role: "read" } });
    store.removeProject(project.id);
    expect(reason(store.accept(homeless.code, ATTEMPT, "app"))).toBe("no-access");
    now += 2 * MINUTE;
    expect(reason(store.accept(late.code, ATTEMPT, "app"))).toBe("expired");
    expect(store.revoke(late.id)).toBe(false);
    expect(store.credentials()).toEqual([]);
    store.removePrincipal(person.id);
    expect(reason(store.invitation(code))).toBe("unknown");
  });

  test("only a person who has an access there is invited", () => {
    const agent = store.addPrincipal("agent", "claude");
    const { person, project } = invited();
    const other = store.addProject("Bank", join(base, "bank"));
    store.grant(agent.id, project.id, "write");
    const lasts = { lifeMs: INVITATION_MS, days: 1 };
    expect(() => store.invite(agent.id, project.id, lasts)).toThrow("token");
    expect(() => store.invite(person.id, other.id, lasts)).toThrow("no access");
  });

  test("a browser invited stays signed in as long as its device, which ends with it", () => {
    const { project, code } = invited();
    const accepted = store.accept(code, null, "browser");
    if (!accepted.ok) throw new Error(accepted.reason);
    const { secret, expiresAt } = store.openSession(accepted.identity);
    expect(expiresAt).toBe(now + 30 * DAY);
    now += SESSION_MS + DAY;
    const session = store.resumeSession(secret) as Identity;
    expect(store.roleOf(session, project.id)).toBe("write");
    store.endSession(session);
    expect(store.credentials()[0]?.revokedAt).toBe(now);
  });

  test("neither the code nor what it gave is in the file", async () => {
    const { code } = invited();
    const accepted = store.accept(code, ATTEMPT, "app");
    const token = accepted.ok ? accepted.token : "";
    expect(token).not.toBe("");
    for (const name of await fs.readdir(data)) {
      // oxlint-disable-next-line no-await-in-loop -- three small files
      const bytes = await fs.readFile(join(data, name));
      for (const text of [code, token, ATTEMPT]) expect(bytes.includes(text)).toBe(false);
    }
  });

  // An update that does not start goes back to the version before, on the same file.
  test("a file of before the codes takes them, and is still one the version before opens", () => {
    const { person, project } = invited();
    const { token } = store.issue(person.id, 1);
    store.close();
    const db = new DatabaseSync(join(data, "access.sqlite"));
    db.exec("DROP TABLE invitations");
    store = openAccessStore(data, { clock: () => now });
    expect(store.roleOf(identityOf(token), project.id)).toBe("write");
    const lasts = { lifeMs: INVITATION_MS, days: 1 };
    const { code } = store.invite(person.id, project.id, lasts);
    expect(store.accept(code, ATTEMPT, "app").ok).toBe(true);
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    db.close();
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

  test("invites a device of a person, shows it, and takes it back alone", async () => {
    now = Date.now();
    await fs.mkdir(join(base, "shop"));
    const project = idIn((await run("project", "add", "Shop", join(base, "shop"))).text);
    await run("person", "add", "Ann");
    await run("agent", "add", "claude");
    await run("grant", "claude", "Shop", "write");
    expect(await run("invite", "Ann", "Shop")).toMatchObject({ code: 2 });
    await run("grant", "Ann", "Shop", "read");
    const mistakes = await Promise.all([
      run("invite", "claude", "Shop"),
      run("invite", "Ann", "Shop", "--expires", "8d"),
      run("invite", "Ann", "Shop", "--expires", "0m"),
      run("invite", "Ann", "Shop", "--days", "0"),
      run("invite", "Ann", "Shop", "--url", "http://design.example.com"),
      run("token", "Ann", "--expires", "5m"),
      run("list", "--url", "https://design.example.com"),
    ]);
    expect(mistakes.map(({ code }) => code)).toEqual(mistakes.map(() => 2));
    expect(store.invitations()).toEqual([]);

    const url = ["--url", "https://design.example.com"];
    const { text } = await run("invite", "Ann", "Shop", ...url, "--expires", "24h", "--days", "5");
    const shown = /Code {2}(\S+)/.exec(text)?.[1] ?? "";
    expect(text).toContain(`Link  https://design.example.com/projects/${project}#code=${shown}\n`);
    expect(text).toContain("Ann may read the project Shop");
    const [invitation] = store.invitations();
    expect(Math.abs((invitation?.expiresAt ?? 0) - now - DAY)).toBeLessThan(60_000);
    const pending = await run("list");
    expect(pending.text).toContain(`invitation ${invitation?.id} to Shop, not used yet`);
    expect(pending.text).not.toContain(shown);

    const accepted = store.accept(readCode(shown) ?? "", null, "browser");
    if (!accepted.ok) throw new Error(accepted.reason);
    const { credentialId } = accepted.identity;
    const { text: listed } = await run("list");
    expect(listed).toContain(`device ${credentialId}, a browser, signed in on `);
    expect(listed).not.toContain("invitation");
    expect((await run("revoke", credentialId)).text).toBe(`The device ${credentialId} is revoked.`);
    expect(await run("revoke", credentialId)).toMatchObject({ code: 2 });

    // With no address, it says where the code goes; one not used is taken back by its ID.
    const other = await run("invite", "Ann", "Shop");
    expect(other.text).toContain(`/projects/${project}`);
    expect(other.text).not.toContain("#code");
    const id = store.invitations()[0]?.id ?? "";
    expect((await run("revoke", id)).text).toBe(`The invitation ${id} is revoked.`);
    expect(store.invitations()).toEqual([]);

    // One that someone used meanwhile: what it gave ends, and is named.
    const third = store.invite(accepted.identity.principal.id, project, { lifeMs: DAY, days: 5 });
    const used = store.accept(third.code, null, "app");
    if (!used.ok) throw new Error(used.reason);
    const device = used.identity.credentialId;
    expect((await run("revoke", third.id)).text).toBe(
      `The invitation ${third.id} was used already: the device ${device} it signed in is revoked.`,
    );
    expect(store.authenticate(used.token)).toBeNull();
    expect(await run("revoke", third.id)).toMatchObject({ code: 2 });
  });

  test("no mistake says the code it was given", async () => {
    await fs.mkdir(join(base, "shop"));
    await run("project", "add", "Shop", join(base, "shop"));
    await run("person", "add", "Ann");
    const link = "https://design.example.com/projects/0123abcd#code=4HN8-0VC5-RJ2D";
    const mistakes = await Promise.all([
      run("invite", "Ann", "Shop", "--url", link),
      run("invite", "Ann", "Shop", "--url", link.replace("https", "http")),
      run("invite", "Ann", "Shop", "--url", link.replace("https://", "")),
      run("invite", "Ann", link),
      run("invite", "4hn8-0vc5-rj2d", "Shop"),
      run("revoke", "4HN8-0VC5-RJ2D"),
      run("revoke", "4hn80vc5rj2d"),
      run("revoke", link),
      run(link),
    ]);
    for (const { code, text } of mistakes) {
      expect(code).toBe(2);
      expect(text).not.toMatch(/4hn8/i);
    }
    // What is an ID is said.
    expect((await run("revoke", "0123456789abcdef")).text).toContain("0123456789abcdef");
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
