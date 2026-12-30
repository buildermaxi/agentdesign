import {
  type Account,
  type ProjectEntry,
  type ProjectsReport,
  type RemotePlace,
  SCHEMA_VERSION,
  SYNC_PROTOCOLS,
} from "@opendesign/core";
import type { NotThere } from "@opendesign/server";
import { beforeEach, describe, expect, test } from "bun:test";
import { createPlaceLists, type PlaceListsOptions } from "../src/place-lists.ts";
import type { PlaceState } from "../src/places.ts";
import { fakeCredentials } from "./fake-credentials.ts";
import { fakeStore } from "./fake-store.ts";

const STUDIO = "https://design.example.com";
const LAB = "https://lab.example.com";
const SHOP: RemotePlace = { origin: STUDIO, project: "5a0b" };
const BANK: RemotePlace = { origin: STUDIO, project: "7c1d" };
const DEPOT: RemotePlace = { origin: LAB, project: "5a0b" };
const START = Date.parse("2026-12-30T14:32:00.000Z");

const project = (id: string) => ({ id, name: id, writes: true });
const account = (id: string, ...projects: string[]): Account => ({
  id,
  name: id,
  expiresAt: "2027-03-28T12:00:00.000Z",
  projects: projects.map(project),
});
const design = (name: string, thumbnail: string | null = null): ProjectEntry => ({
  path: `opendesign://${name}`,
  name,
  modified: null,
  opened: null,
  pages: 1,
  missing: false,
  empty: false,
  thumbnail,
});
const report = (...projects: ProjectEntry[]): ProjectsReport => ({
  folder: "x",
  home: "/",
  projects,
});
const hash = (letter: string) => letter.repeat(64);
const keyOf = (at: RemotePlace | null) => (at === null ? "this" : `${at.origin} ${at.project}`);

type Server = {
  files: ProjectsReport;
  person: Account | null;
  refuses: NotThere["reason"] | null;
  /** What it answers waits for that. */
  slow: Promise<void> | null;
};

let clock = START;
beforeEach(() => void (clock = START));

/** Two projects of one server and one of another; `live`: those the window has a link to. */
function harness(options: Partial<PlaceListsOptions> = {}) {
  const store = fakeStore([
    { origin: STUDIO, projects: [project("5a0b"), project("7c1d")] },
    { origin: LAB, projects: [project("5a0b")] },
  ]);
  const { credentials, tokens } = fakeCredentials({ [STUDIO]: "od_1", [LAB]: "od_2" });
  const servers = new Map<string, Server>(
    [SHOP, BANK, DEPOT].map((at) => [
      keyOf(at),
      {
        files: report(design(at.project, hash(at.project[0]!))),
        person: account("ann", "5a0b", "7c1d"),
        refuses: null,
        slow: null,
      },
    ]),
  );
  const h = {
    store,
    tokens,
    asked: [] as string[],
    refused: [] as string[],
    paused: new Set<string>(),
    live: new Map<string, PlaceState>([["this", { is: "there" }]]),
    here: report(design("local", hash("e"))),
    server: (at: RemotePlace) => servers.get(keyOf(at))!,
    changes: 0,
    picture: 1000,
  };
  const get = async (at: RemotePlace | null, target: string) => {
    h.asked.push(`${keyOf(at)} ${target.slice(0, 20)}`);
    if (at !== null) await h.server(at).slow;
    return { status: 200, type: "image/png", bytes: new Uint8Array(h.picture) };
  };
  const files = async (at: RemotePlace) => {
    h.asked.push(`${keyOf(at)} files`);
    const answered = h.server(at).files;
    await h.server(at).slow;
    return answered;
  };
  const lists = createPlaceLists({
    servers: () => store.servers,
    token: (origin) => credentials.of(origin).read,
    placeAt(at) {
      const state = h.live.get(keyOf(at));
      if (state === undefined) return undefined;
      return {
        state,
        requests: { files: async () => (at === null ? h.here : files(at)) },
        link: { now: { client: { get: (target: string) => get(at, target) } } },
      } as never;
    },
    connect: (at) => ({
      async identity() {
        h.asked.push(`${keyOf(at)} identity`);
        const { refuses, slow } = h.server(at);
        await slow;
        return refuses === null
          ? ({ ok: true, identity: IDENTITY } as never)
          : { ok: false, reason: refuses, message: "No." };
      },
      account: async () => h.server(at).person,
      list: () => files(at),
      get: (target) => get(at, target),
    }),
    isPaused: (origin) => h.paused.has(origin),
    onRefused: (origin) => void h.refused.push(origin),
    onChange: () => void h.changes++,
    now: () => clock,
    ...options,
  });
  const of = (at: RemotePlace | null) =>
    lists.report().find(({ place }) => keyOf(place) === keyOf(at));
  const names = (at: RemotePlace | null) => of(at)?.designs.map(({ name }) => name);
  return Object.assign(h, { lists, of, names });
}
const IDENTITY = { version: "0.3.0", protocols: SYNC_PROTOCOLS, schema: SCHEMA_VERSION };
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 5));

describe("a search", () => {
  test("asks nobody until it begins, then every place, and says what each has as it comes", async () => {
    const h = harness();
    await settle();
    expect(h.asked).toEqual([]);
    expect(h.lists.report()).toEqual([]);
    const slow = Promise.withResolvers<void>();
    h.server(DEPOT).slow = slow.promise;
    h.lists.search(true);
    expect(h.lists.report().map(({ state }) => state)).toEqual(Array(4).fill("asking"));
    await settle();
    expect(h.names(null)).toEqual(["local"]);
    expect(h.names(SHOP)).toEqual(["5a0b"]);
    expect(h.of(BANK)?.state).toBe("there");
    expect(h.of(DEPOT)).toMatchObject({ state: "asking", listed: null, designs: [] });
    slow.resolve();
    await settle();
    expect(h.of(DEPOT)?.state).toBe("there");
    // Over, and begun again soon after: nothing is asked twice.
    const { length } = h.asked;
    h.lists.search(false);
    expect(h.lists.report()).toEqual([]);
    h.lists.search(true);
    await settle();
    expect(h.asked).toHaveLength(length);
    clock += 31_000;
    h.lists.search(false);
    h.lists.search(true);
    // What it said before is still there while it is asked again.
    expect(h.names(SHOP)).toEqual(["5a0b"]);
    await settle();
    expect(h.asked.length).toBeGreaterThan(length);
  });

  test("one server that does not answer holds up no other, and is not waited for once per project", async () => {
    const h = harness();
    h.store.keep({
      origin: STUDIO,
      projects: Array.from({ length: 30 }, (_, at) => project(`a${at.toString(16)}`)),
    });
    const list = h.store.servers[0]!.projects;
    const dead: Server = {
      files: report(),
      person: null,
      refuses: "nothing",
      slow: null,
    };
    h.server = (
      (of) => (at: RemotePlace) =>
        at.origin === LAB ? of(at) : dead
    )(h.server);
    h.lists.search(true);
    await settle();
    expect(h.of(DEPOT)?.state).toBe("there");
    const states = list.map(({ id }) => h.of({ origin: STUDIO, project: id })?.state);
    expect(new Set(states)).toEqual(new Set(["away"]));
    expect(h.asked.filter((one) => one.includes("identity")).length).toBeLessThanOrEqual(5);
  });

  test("a place that did not answer is asked again once something of its server changed", async () => {
    const h = harness();
    h.server(DEPOT).refuses = "nothing";
    h.lists.search(true);
    await settle();
    expect(h.of(DEPOT)?.state).toBe("away");
    h.server(DEPOT).refuses = null;
    h.lists.again();
    await settle();
    expect(h.of(DEPOT)?.state).toBe("away");
    clock += 5000;
    h.lists.again();
    await settle();
    expect(h.of(DEPOT)?.state).toBe("there");
  });

  test("a server that is paused is asked nothing, and what it had is looked in", async () => {
    const h = harness();
    h.lists.search(true);
    await settle();
    h.lists.search(false);
    h.paused.add(STUDIO);
    // One project of it still has its connection, which goes on.
    h.live.set(keyOf(BANK), { is: "there" });
    clock += 31_000;
    h.asked.length = 0;
    h.lists.search(true);
    await settle();
    expect(h.asked.filter((one) => one.split(" ")[0] === STUDIO)).toEqual([`${keyOf(BANK)} files`]);
    expect(h.of(SHOP)).toMatchObject({ state: "away", listed: new Date(START).toISOString() });
    expect(h.names(SHOP)).toEqual(["5a0b"]);
    expect(h.of(BANK)?.state).toBe("there");
    // Nor for a picture nobody had seen.
    h.asked.length = 0;
    expect(await h.lists.thumbnail(SHOP, hash("5"))).toBeNull();
    clock += 5000;
    h.lists.again();
    await settle();
    expect(h.asked).toEqual([]);
    h.paused.clear();
    h.lists.again();
    await settle();
    expect(h.of(SHOP)?.state).toBe("there");
  });

  test("a server signed in to meanwhile is searched too", async () => {
    const h = harness();
    delete h.tokens[LAB];
    h.lists.search(true);
    await settle();
    expect(h.of(DEPOT)).toBeUndefined();
    h.tokens[LAB] = "od_3";
    h.lists.again();
    await settle();
    expect(h.names(DEPOT)).toEqual(["5a0b"]);
  });

  test("goes through the link of a place the window has, and through no other while that is away", async () => {
    const h = harness();
    h.live.set(keyOf(SHOP), { is: "there" });
    h.live.set(keyOf(DEPOT), { is: "away", step: "network", since: "x", message: "x" });
    h.lists.search(true);
    await settle();
    expect(h.asked).toContain(`${keyOf(SHOP)} files`);
    expect(h.asked).not.toContain(`${keyOf(SHOP)} identity`);
    expect(h.asked.filter((one) => one.split(" ")[0] === LAB)).toEqual([]);
    expect(h.of(DEPOT)?.state).toBe("away");
  });

  test("past the most designs kept, says which places it does not look in", async () => {
    const h = harness({ maxDesigns: 2 });
    h.lists.search(true);
    await settle();
    const states = h.lists.report().map(({ state }) => state);
    expect(states.toSorted()).toEqual(["there", "there", "unasked", "unasked"]);
    // The next one starts from what is used now.
    h.lists.search(false);
    clock += 31_000;
    h.lists.heard(null, report(design("a"), design("b")));
    h.lists.search(true);
    expect(h.names(null)).toEqual(["a", "b"]);
  });
});

/** The Shop, listed and seen by Home, then gone. */
async function seen(options: Partial<PlaceListsOptions> = {}) {
  const h = harness(options);
  h.live.set(keyOf(SHOP), { is: "there" });
  h.lists.signedIn(STUDIO, account("ann", "5a0b", "7c1d"));
  h.lists.heard(SHOP, report(design("card", hash("a")), design("page", hash("b"))));
  expect(await h.lists.thumbnail(SHOP, hash("a"))).not.toBeNull();
  clock += 60_000;
  return h;
}

describe("what is kept of a server that is away", () => {
  const AWAY = { is: "away", step: "network", since: "x", message: "x" } as const;

  test("is its last list, each thumbnail that was seen with its date", async () => {
    const h = await seen();
    // It shows while the server is away, and not before.
    expect(h.lists.report()).toEqual([]);
    h.live.set(keyOf(SHOP), AWAY);
    const listed = new Date(START).toISOString();
    expect(h.lists.report()).toEqual([
      {
        place: SHOP,
        state: "away",
        listed,
        designs: [
          { ...design("card", hash("a")), pictured: listed },
          { ...design("page"), pictured: null },
        ],
      },
    ]);
    const { length } = h.asked;
    expect((await h.lists.thumbnail(SHOP, hash("a")))?.type).toBe("image/png");
    expect(await h.lists.thumbnail(SHOP, hash("b"))).toBeNull();
    expect(h.asked).toHaveLength(length);
  });

  test("a design changed since shows its last thumbnail, dated when it was how the design was", async () => {
    const h = await seen();
    h.lists.heard(SHOP, report(design("card", hash("c"))));
    h.live.set(keyOf(SHOP), AWAY);
    const [card] = h.of(SHOP)!.designs;
    expect(card).toMatchObject({
      thumbnail: hash("a"),
      pictured: new Date(START).toISOString(),
    });
    expect(h.of(SHOP)?.listed).toBe(new Date(START + 60_000).toISOString());
  });

  test("a design no longer listed takes its thumbnail with it", async () => {
    const h = await seen();
    h.lists.heard(SHOP, report());
    h.live.set(keyOf(SHOP), AWAY);
    expect(await h.lists.thumbnail(SHOP, hash("a"))).toBeNull();
  });

  const gone: Record<string, (h: Awaited<ReturnType<typeof seen>>) => void> = {
    "the person signs out": (h) => h.lists.forget(STUDIO),
    "the project is refused": (h) => h.lists.forget(STUDIO, "5a0b"),
    "the project is taken away": (h) => h.lists.signedIn(STUDIO, account("ann", "7c1d")),
    "another person signs in": (h) => h.lists.signedIn(STUDIO, account("bob", "5a0b", "7c1d")),
  };
  for (const [why, happens] of Object.entries(gone)) {
    test(`is gone once ${why}, with what was on its way`, async () => {
      const h = await seen();
      const slow = Promise.withResolvers<void>();
      h.server(SHOP).slow = slow.promise;
      const late = h.lists.thumbnail(SHOP, hash("b"));
      h.lists.search(true);
      happens(h);
      h.lists.search(false);
      slow.resolve();
      expect(await late).toBeNull();
      await settle();
      h.live.set(keyOf(SHOP), AWAY);
      expect(h.of(SHOP)?.designs ?? []).toEqual([]);
      expect(await h.lists.thumbnail(SHOP, hash("a"))).toBeNull();
    });
  }

  test("stays when what is refused is another project", async () => {
    const h = await seen();
    h.lists.forget(STUDIO, "7c1d");
    h.lists.forget(LAB);
    h.live.set(keyOf(SHOP), AWAY);
    expect(h.names(SHOP)).toEqual(["card", "page"]);
  });

  test("is given to nobody behind the question of its server", async () => {
    const h = await seen();
    h.live.set(keyOf(SHOP), { is: "asks", message: null, busy: false });
    expect(await h.lists.thumbnail(SHOP, hash("a"))).toBeNull();
    h.lists.search(true);
    await settle();
    expect(h.of(SHOP)).toEqual({ place: SHOP, state: "closed", listed: null, designs: [] });
  });

  test("goes when a search finds the person let in no more, and its server is looked at", async () => {
    const h = harness();
    h.lists.search(true);
    await settle();
    expect(await h.lists.thumbnail(SHOP, hash("5"))).not.toBeNull();
    h.server(SHOP).refuses = "no-access";
    clock += 31_000;
    h.lists.search(false);
    h.lists.search(true);
    await settle();
    expect(h.of(SHOP)).toEqual({ place: SHOP, state: "closed", listed: null, designs: [] });
    expect(await h.lists.thumbnail(SHOP, hash("5"))).toBeNull();
    expect(h.refused).toEqual([STUDIO]);
    // Another project of it is still theirs.
    expect(h.of(BANK)?.state).toBe("there");
  });

  test("keeps no more bytes than it may, the one seen the longest ago first", async () => {
    const h = await seen({ maxBytes: 2500 });
    await h.lists.thumbnail(SHOP, hash("b"));
    h.lists.heard(
      SHOP,
      report(design("card", hash("a")), design("page", hash("b")), design("third", hash("c"))),
    );
    await h.lists.thumbnail(SHOP, hash("a"));
    await h.lists.thumbnail(SHOP, hash("c"));
    h.live.set(keyOf(SHOP), AWAY);
    expect(h.of(SHOP)?.designs.map(({ thumbnail }) => thumbnail)).toEqual([
      hash("a"),
      null,
      hash("c"),
    ]);
  });

  test("is gone once the access ends by itself, which the server cannot say then", async () => {
    const h = await seen();
    h.live.set(keyOf(SHOP), AWAY);
    clock = Date.parse(account("ann").expiresAt) - 1;
    expect(h.names(SHOP)).toEqual(["card", "page"]);
    clock += 1;
    expect(await h.lists.thumbnail(SHOP, hash("a"))).toBeNull();
    expect(h.of(SHOP)?.designs ?? []).toEqual([]);
  });

  test("a picture not drawn yet is had once the window left its place, asked of the right server", async () => {
    const h = await seen();
    h.live.delete(keyOf(SHOP));
    h.asked.length = 0;
    const drawn = await Promise.all([1, 2].map(() => h.lists.thumbnail(SHOP, hash("b"))));
    expect(drawn.map((one) => one?.type)).toEqual(["image/png", "image/png"]);
    // What answers there is looked at before it is given the credential.
    expect(h.asked[0]).toBe(`${keyOf(SHOP)} identity`);
    expect(h.asked.filter((one) => one.endsWith("identity"))).toHaveLength(1);
  });

  test("a thumbnail nobody listed is asked of no server", async () => {
    const h = await seen();
    const { length } = h.asked;
    expect(await h.lists.thumbnail(SHOP, hash("f"))).toBeNull();
    expect(await h.lists.thumbnail(BANK, hash("a"))).toBeNull();
    expect(h.asked).toHaveLength(length);
  });
});
