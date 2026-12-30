import type { Account } from "@opendesign/core";
import type { NotThere } from "@opendesign/server";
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

function harness(
  origins: readonly string[] = [HOME],
  more: Partial<Parameters<typeof createServers>[0]> = {},
) {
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
    asked: [] as { origin: string; token: string | null }[],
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
    onChange: () => undefined,
    retryMs: 5,
    ...more,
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
    link: { lastSeen: expect.any(String), problem: null, nextTry: null, paused: null },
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

/** Servers looked at on a clock the test moves. */
function onClock(origins?: readonly string[]) {
  const start = Date.parse("2026-12-30T10:00:00.000Z");
  let at = 0;
  let last = 0;
  const waiting = new Map<number, { at: number; run: () => void }>();
  const back: string[] = [];
  const h = harness(origins, {
    retryMs: 1_000,
    now: () => start + at,
    timers: {
      setTimeout(run, ms) {
        waiting.set(++last, { at: at + ms, run });
        return last;
      },
      clearTimeout: (timer) => void waiting.delete(timer as number),
    },
    onBack: (origin) => back.push(origin),
  });
  return Object.assign(h, {
    back,
    iso: (ms: number) => new Date(start + ms).toISOString(),
    async pass(ms: number) {
      at += ms;
      for (const [timer, one] of waiting) {
        if (one.at > at) continue;
        waiting.delete(timer);
        one.run();
      }
      await Bun.sleep(0);
    },
  });
}

test("a problem says since when, when it was last fine and when it is looked at again", async () => {
  const h = onClock();
  h.all.watch(true);
  await h.pass(0);
  expect(h.list()[0]!.link).toEqual({
    lastSeen: h.iso(0),
    problem: null,
    nextTry: null,
    paused: null,
  });
  h.answer = async () => not("nothing");
  await h.pass(60_000);
  const problem = { step: "network", outage: true, since: h.iso(60_000) };
  expect(h.list()[0]!.link).toMatchObject({
    lastSeen: h.iso(0),
    problem,
    nextTry: h.iso(61_000),
  });
  // Later each time, of the same outage.
  await h.pass(1_000);
  expect(h.list()[0]!.link).toMatchObject({ problem, nextTry: h.iso(63_000) });
  h.answer = async () => ({ ok: true, account: ann() });
  await h.pass(2_000);
  expect(h.list()[0]!.link).toMatchObject({ lastSeen: h.iso(63_000), problem: null });
  expect(h.back).toEqual([HOME]);
});

test("one that is paused is asked nothing until the person asks, and no other is concerned", async () => {
  const h = onClock([HOME, LAB]);
  h.answer = async () => not("nothing");
  h.all.watch(true);
  await h.pass(0);
  h.all.pause(HOME);
  h.asked.length = 0;
  await h.pass(120_000);
  h.all.watch(false);
  h.all.watch(true);
  await h.pass(120_000);
  expect([...new Set(h.asked.map(({ origin }) => origin))]).toEqual([LAB]);
  expect(h.asked.length).toBeGreaterThan(1);
  const of = (origin: string) => h.list().find((one) => one.origin === origin)!.link;
  expect(of(HOME)).toMatchObject({ paused: h.iso(0), nextTry: null });
  expect(of(LAB).paused).toBeNull();
  await h.all.tryNow(HOME);
  expect(of(HOME).paused).toBeNull();
  expect(of(HOME).nextTry).not.toBeNull();
});

test("a look on its way when it is paused says nothing", async () => {
  const h = onClock();
  const { promise, resolve: answer } = Promise.withResolvers<NotThere>();
  h.answer = () => promise;
  h.all.watch(true);
  h.all.pause(HOME);
  answer(not("nothing"));
  await h.pass(60_000);
  expect(h.asked).toHaveLength(1);
  expect(h.list()[0]).toMatchObject({ state: { is: "unknown" }, link: { problem: null } });
});

test("an access the server ended is told from one the person gave up", async () => {
  const h = onClock();
  h.answer = async () => not("signed-out");
  h.all.watch(true);
  await h.pass(0);
  expect(h.state()).toEqual({ is: "signed-out", ended: true });
  const other = onClock();
  other.credentials.of(HOME).forget();
  await other.all.tryNow(HOME);
  expect(other.state()).toEqual({ is: "signed-out" });
});

test("as the machine wakes or has a network again, each server with a problem is looked at, but one paused", async () => {
  const h = onClock([HOME, LAB]);
  h.answer = async () => not("nothing");
  h.all.wake();
  expect(h.asked).toEqual([]);
  h.all.watch(true);
  await h.pass(0);
  h.all.pause(HOME);
  h.asked.length = 0;
  h.all.wake();
  await h.pass(0);
  expect(h.asked.map(({ origin }) => origin)).toEqual([LAB]);
});
