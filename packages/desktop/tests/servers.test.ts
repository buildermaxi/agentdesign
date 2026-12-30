import type { Account } from "@opendesign/core";
import type { NotThere } from "@opendesign/server";
import { afterEach, expect, test } from "bun:test";
import { createServers, type Servers } from "../src/servers.ts";
import { fakeCredentials } from "./fake-credentials.ts";
import { fakeStore, NO_MARK } from "./fake-store.ts";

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
  const store = fakeStore(origins.map((origin) => ({ origin, projects: [] })));
  const h = Object.assign(kept, {
    store,
    asked: [] as { origin: string; token: string | null }[],
    accounts: [] as (string | null)[],
    answer: async (_origin: string): Promise<{ ok: true; account: Account } | NotThere> => ({
      ok: true,
      account: ann(),
    }),
    list: () => made.at(-1)!.list(),
    state: (at = 0) => h.list()[at]?.state,
  });
  const all = createServers({
    store,
    credentials: kept.credentials,
    look(origin, token) {
      h.asked.push({ origin, token: token() });
      return h.answer(origin);
    },
    onAccount: (_, account) => void h.accounts.push(account?.id ?? null),
    onChange: () => undefined,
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
    ...NO_MARK,
  });
  expect(at(LAB)?.state).toEqual({ is: "refused", message: "It said elsewhere." });
});

test("each problem shows for its own cause, and goes away by itself", async () => {
  for (const [reason, state] of [
    ["nothing", { is: "away" }],
    ["elsewhere", { is: "refused", message: "It said elsewhere." }],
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

test("a server whose secrets stay on the disk stays in the list, to be removed again", async () => {
  const h = harness();
  h.stuck = true;
  expect(h.all.remove(HOME)).toBe(false);
  expect(h.list().map(({ origin }) => origin)).toEqual([HOME]);
  h.stuck = false;
  expect(h.all.remove(HOME)).toBe(true);
  expect(h.list()).toEqual([]);
});

test("one that still answered as it went is looked at again soon, not a minute later", async () => {
  const h = harness();
  h.all.watch(true);
  await until(() => h.state()?.is === "in");
  // Its last answer, as it ends: something of it said already that it is gone.
  await h.all.lookSoon(HOME);
  expect(h.state()?.is).toBe("in");
  h.answer = async () => not("nothing");
  await until(() => h.state()?.is === "away");
});
