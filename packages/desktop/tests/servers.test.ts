import type { Account } from "@opendesign/core";
import type { NotThere, RemoteAccess } from "@opendesign/server";
import { afterEach, expect, test } from "bun:test";
import type { KeptServer, PlacesStore } from "../src/places-store.ts";
import { createServers, type Servers } from "../src/servers.ts";
import { fakeCredentials } from "./fake-credentials.ts";

const HOME = "https://design.example.com";
const LAB = "https://lab.example.com";
const ann = (projects: Account["projects"] = []): Account => ({
  id: "a1",
  name: "Ann",
  expiresAt: "2027-03-28T12:00:00.000Z",
  projects,
});
const not = (reason: NotThere["reason"]): NotThere => ({
  ok: false,
  reason,
  message: `It said ${reason}.`,
});

let made: Servers[] = [];
afterEach(() => {
  for (const servers of made) servers.watch(false);
  made = [];
});

function harness(origins: readonly string[] = [HOME]) {
  const kept = fakeCredentials(Object.fromEntries(origins.map((origin) => [origin, "od_1"])));
  let servers: KeptServer[] = origins.map((origin) => ({ origin, projects: [] }));
  const store: PlacesStore = {
    get servers() {
      return servers;
    },
    last: null,
    keep(server) {
      servers = [...servers.filter(({ origin }) => origin !== server.origin), server];
    },
    remove: (origin) => void (servers = servers.filter((one) => one.origin !== origin)),
    open: () => undefined,
  };
  const h = Object.assign(kept, {
    store,
    asked: [] as { origin: string; token: string | null; headers: object }[],
    poked: [] as string[],
    answer: async (
      _origin: string,
      _access: RemoteAccess,
    ): Promise<{ ok: true; account: Account } | NotThere> => ({ ok: true, account: ann() }),
    list: () => made.at(-1)!.list(),
    state: (at = 0) => h.list()[at]?.state,
  });
  const all = createServers({
    store,
    credentials: kept.credentials,
    look(origin, access) {
      h.asked.push({ origin, token: access.token(), headers: access.headers() });
      return h.answer(origin, access);
    },
    onChange: () => undefined,
    onAccess: (origin) => void h.poked.push(origin),
    retryMs: 5,
  });
  made.push(all);
  return Object.assign(h, { all });
}

async function until(holds: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- one look after the other
  while (!holds()) await new Promise((resolve) => setTimeout(resolve, 2));
}

test("nothing is asked until somebody looks, then each server shows what it answers", async () => {
  const h = harness([HOME, LAB]);
  expect(h.list().map(({ state }) => state)).toEqual([{ is: "unknown" }, { is: "unknown" }]);
  expect(h.asked).toEqual([]);
  const shop = { id: "5a0b", name: "Shop", writes: false };
  h.answer = async (origin) =>
    origin === LAB ? not("elsewhere") : { ok: true, account: ann([shop]) };
  h.all.watch(true);
  await until(() => h.list().every(({ state }) => state.is !== "unknown"));
  const at = (origin: string) => h.list().find((one) => one.origin === origin);
  expect(at(HOME)).toEqual({
    origin: HOME,
    projects: [shop],
    state: { is: "in", name: "Ann", until: "2027-03-28T12:00:00.000Z" },
    busy: false,
    access: false,
  });
  expect(at(LAB)?.state).toEqual({ is: "stopped" });
});

test("each problem shows for its own cause, and goes away by itself", async () => {
  for (const [reason, state] of [
    ["nothing", { is: "away" }],
    ["elsewhere", { is: "stopped" }],
    ["no-access", { is: "refused", message: "It said no-access." }],
    ["other", { is: "refused", message: "It said other." }],
  ] as const) {
    const h = harness();
    h.answer = async () => not(reason);
    h.all.watch(true);
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await until(() => h.state()?.is !== "unknown");
    expect(h.state()).toEqual(state);
    h.answer = async () => ({ ok: true, account: ann() });
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await until(() => h.state()?.is === "in");
    h.all.watch(false);
  }
});

test("an access that ended is forgotten, and asked no more until there is another", async () => {
  const h = harness();
  h.answer = async () => not("signed-out");
  h.all.watch(true);
  await until(() => h.state()?.is === "signed-out");
  expect(h.tokens).toEqual({});
  await h.all.tryNow(HOME);
  expect(h.asked).toHaveLength(1);
  h.all.signedIn(HOME, ann());
  expect(h.state()?.is).toBe("in");
});

test("an answer that comes after a newer one says nothing", async () => {
  const h = harness();
  const slow = Promise.withResolvers<NotThere>();
  h.answer = () => slow.promise;
  const looking = h.all.tryNow(HOME);
  expect(h.list()[0]?.busy).toBe(true);
  h.all.signedIn(HOME, ann());
  slow.resolve(not("signed-out"));
  await looking;
  expect(h.state()?.is).toBe("in");
  expect(h.list()[0]?.busy).toBe(false);
  expect(h.tokens).toEqual({ [HOME]: "od_1" });
});

/** What a server behind Cloudflare Access answers. */
const passes = ({ headers }: RemoteAccess) =>
  headers()["cf-access-client-secret"] === "s3cret"
    ? { ok: true as const, account: ann() }
    : not("elsewhere");

test("what Cloudflare Access is shown is tried first: one it refuses is not kept", async () => {
  const h = harness();
  h.answer = async (_origin, access) => passes(access);
  expect(await h.all.setAccess(HOME, "id", "wrong")).toContain("did not let this app in");
  expect([h.headers, h.poked]).toEqual([{}, []]);
  expect(await h.all.setAccess(HOME, "id", "s3cret\nAuthorization: x")).toContain("one line");
  for (const [id, secret] of [
    ["id", "s3cret\nX-Extra: 1"],
    ["id\r\nX-Extra: 1", "s3cret"],
  ] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    expect(await h.all.setAccess(HOME, id, secret)).toContain("one line");
  }
  expect(await h.all.setAccess(HOME, "id", "")).toContain("one line");
  expect(await h.all.setAccess(HOME, "id", "s3cret")).toBeNull();
  expect(h.headers[HOME]).toEqual({
    "cf-access-client-id": "id",
    "cf-access-client-secret": "s3cret",
  });
  expect([h.poked, h.state()?.is]).toEqual([[HOME], "in"]);
  expect(await h.all.setAccess(HOME, "", "")).toBeNull();
  expect([h.headers, h.state()?.is]).toEqual([{}, "stopped"]);
});

test("a server removed is forgotten with its secrets, whatever it still answers", async () => {
  const h = harness([HOME, LAB]);
  const slow = Promise.withResolvers<{ ok: true; account: Account }>();
  h.answer = () => slow.promise;
  const looking = h.all.tryNow(HOME);
  h.all.remove(HOME);
  slow.resolve({ ok: true, account: ann() });
  await looking;
  expect(h.list().map(({ origin }) => origin)).toEqual([LAB]);
  expect(h.tokens).toEqual({ [LAB]: "od_1" });
});

test("a service token still being tried is not kept once another is given, or it is forgotten", async () => {
  const h = harness();
  h.answer = async (_origin, access) => passes(access);
  await h.all.setAccess(HOME, "old", "s3cret");
  for (const [id, secret, kept] of [
    ["", "", undefined],
    ["new", "s3cret", "new"],
  ] as const) {
    const slow = Promise.withResolvers<{ ok: true; account: Account }>();
    h.answer = () => slow.promise;
    const first = h.all.setAccess(HOME, "late", "s3cret");
    h.answer = async (_origin, access) => passes(access);
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await h.all.setAccess(HOME, id, secret);
    slow.resolve({ ok: true, account: ann() });
    // Nothing to tell: another answer is the one waited for.
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    expect(await first).toBeUndefined();
    expect(h.headers[HOME]?.["cf-access-client-id"]).toBe(kept);
  }
});

test("a service token kept says nothing once another is being tried", async () => {
  const h = harness();
  h.answer = async (_origin, access) => passes(access);
  const looked = Promise.withResolvers<{ ok: true; account: Account }>();
  const looking = Promise.withResolvers<void>();
  let asked = 0;
  h.answer = async (_origin, access) => {
    if (++asked === 1) return passes(access);
    looking.resolve();
    return looked.promise;
  };
  const first = h.all.setAccess(HOME, "old", "s3cret");
  await looking.promise;
  // Its dialog was closed, and opened again for another one.
  const second = h.all.setAccess(HOME, "new", "s3cret");
  looked.resolve({ ok: true, account: ann() });
  expect(await first).toBeUndefined();
  expect(await second).toBeNull();
});

test("a server whose secrets stay on the disk stays in the list, to be removed again", async () => {
  const h = harness();
  h.stuck = true;
  expect(h.all.remove(HOME)).toBe(false);
  expect(h.list().map(({ origin }) => origin)).toEqual([HOME]);
  expect(await h.all.setAccess(HOME, "", "")).toContain("still on");
  h.stuck = false;
  expect(h.all.remove(HOME)).toBe(true);
  expect(h.list()).toEqual([]);
});
