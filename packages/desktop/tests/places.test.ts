import type { Account, RemotePlace, RendererMessage } from "@opendesign/core";
import { readRemoteAddress, type RemoteAddress } from "@opendesign/server";
import { expect, test } from "bun:test";
import type { PageRequests } from "../src/page-requests.ts";
import type { PlaceAgents } from "../src/place-agents.ts";
import { createPlaces, type LinkEvents, type Place } from "../src/places.ts";
import type { RemoteLink, RemoteLinkOptions } from "../src/remote-link.ts";
import type { Reached } from "../src/server-link.ts";
import type { PlaceTabs } from "../src/tabs.ts";
import { fakeCredentials } from "./fake-credentials.ts";
import { fakeStore } from "./fake-store.ts";

const HOME = "https://design.example.com";
const OTHER = "https://studio.example.net";
const SHOP: RemotePlace = { origin: HOME, project: "5a0b" };
const SINCE = "2026-12-29T14:32:00.000Z";
const BANK: RemotePlace = { origin: HOME, project: "7c1d" };
/** Another server's, with the ID the Shop has on the first. */
const DEPOT: RemotePlace = { origin: OTHER, project: "5a0b" };
const ann: Account = {
  id: "a1",
  name: "Ann",
  expiresAt: "2027-03-28T12:00:00.000Z",
  projects: [
    { id: "5a0b", name: "Shop", writes: true },
    { id: "7c1d", name: "Bank", writes: false },
  ],
};

const INVITATION = {
  name: "Ann",
  project: ann.projects[0]!,
  expiresAt: "2026-12-29T12:05:00.000Z",
};
const given = (origin: string) => ({ origin, code: "4HN80VC5RJ2D" });

/** What a link was given, and what was done with it. */
type Link = {
  /** Where it is: `null` for this machine. */
  at: string | null;
  events: LinkEvents;
  remote: RemoteLinkOptions | null;
  now: Reached | null;
  started: boolean;
  tried: number;
  woken: number;
  dropped: boolean;
};

/** What a server answers once it is reached, enough for its place. */
const reached = (serves: string) => ({ owned: false, serves }) as unknown as Reached;

const nameOf = (place: Place) => place.at?.project ?? "local";

function harness(first: RemoteAddress | string | null = null) {
  const fake = fakeCredentials({ [HOME]: "od_1", [OTHER]: "od_o" });
  const said: string[] = [];
  const links: Link[] = [];
  const store = fakeStore([
    { origin: HOME, projects: ann.projects },
    { origin: OTHER, projects: [{ ...ann.projects[0]!, name: "Depot" }] },
  ]);
  const make = (what: Pick<Link, "at" | "events" | "remote">) => {
    const made: Link = {
      ...what,
      now: null,
      started: false,
      tried: 0,
      woken: 0,
      dropped: false,
    };
    links.push(made);
    const link: RemoteLink = {
      get now() {
        return made.now;
      },
      joined: what.remote !== null,
      remote: what.remote !== null,
      reach: async () => made.now,
      start: async () => void (made.started = true),
      shown: () => undefined,
      installedFonts: () => undefined,
      quit: async () => ({ ok: true }),
      drop: () => void (made.dropped = true),
      signIn: async (token) => void said.push(`sign in ${what.at} ${token}`),
      tryNow: () => void made.tried++,
      wake: () => void made.woken++,
    };
    return link;
  };
  /** The places with a tab, by their index in `links`. */
  const inUse = new Set<number>();
  const h = Object.assign(fake, {
    said,
    links,
    store,
    inUse,
    leaves: true,
    look: 0,
    lists: 0,
    left: [] as string[][],
  });
  const places = createPlaces({
    store,
    credentials: fake.credentials,
    look: async () => {
      h.look++;
      return { ok: true, account: ann };
    },
    invitation: () => ({
      look: async () => ({ ok: true, invitation: INVITATION }),
      accept: async () => ({ ok: true, token: "od_2", account: ann }),
    }),
    first,
    local: (_, events) => make({ at: null, events, remote: null }),
    remote(options) {
      const { address } = options;
      const at = typeof address === "string" ? address : address.base;
      return make({ at, events: options as never, remote: options });
    },
    equip() {
      const index = links.length - 1;
      return {
        requests: {
          receive(message: RendererMessage) {
            const path = "path" in message ? message.path : "";
            said.push(`${message.type} ${path} at ${links[index]!.at}`);
            inUse.add(index);
            return true;
          },
        } as unknown as PageRequests,
        agents: { close: () => undefined } as PlaceAgents,
        tabs: {
          get inUse() {
            return inUse.has(index);
          },
        } as PlaceTabs,
      };
    },
    events: {
      onReached: (place) => void said.push(`${nameOf(place)} reached`),
      onChanged: (place, list) => void said.push(`${nameOf(place)} changed ${list}`),
      onFailed: (place, message) => void said.push(`${nameOf(place)} failed ${message}`),
      report: (place, message) => void said.push(`${nameOf(place)} report ${message}`),
      tell: (place, message) => void said.push(`${nameOf(place)} tell ${message}`),
      withdraw: (place, message) => void said.push(`${nameOf(place)} withdraw ${message}`),
    },
    async leave(leaving) {
      h.left.push(leaving.map(nameOf));
      // Their tabs close, and no other's.
      if (h.leaves) {
        for (const [index, { at }] of links.entries()) {
          if (leaving.some((place) => at?.startsWith(place.at!.origin))) inUse.delete(index);
        }
      }
      return h.leaves;
    },
    say: (message) => void said.push(message),
    onHome: (place) => void said.push(`home ${nameOf(place)}`),
    onChange: () => undefined,
    onLists: () => void h.lists++,
  });
  return Object.assign(h, { places });
}

const SHOP_AT = `${HOME}/projects/5a0b`;
const BANK_AT = `${HOME}/projects/7c1d`;
const AWAY = { step: "network", since: SINCE, message: "It does not answer." } as const;

test("Home goes from place to place; the link of this machine is one, and stays", () => {
  const h = harness();
  expect(h.places.report()).toMatchObject({ here: null, away: null });
  expect(h.places.goTo(SHOP)).toBe(true);
  expect(h.links.map(({ at, started }) => [at, started])).toEqual([
    [null, false],
    [SHOP_AT, true],
  ]);
  expect(h.said).toEqual(["home 5a0b"]);
  expect(h.links[0]!.dropped).toBe(false);
  expect(h.store.last).toEqual(SHOP);
  expect(h.places.report()).toMatchObject({ here: { ...SHOP, name: "Shop" } });
  // It is there already.
  expect(h.places.goTo({ ...SHOP })).toBe(false);
  expect(h.places.goTo(null)).toBe(true);
  expect(h.store.last).toBeNull();
  // Nothing of it was open: its connections go. This machine's server was never left.
  expect(h.links.map(({ dropped }) => dropped)).toEqual([false, true]);
  expect(h.places.all()).toEqual([h.places.local]);
  expect(h.left).toEqual([]);
});

test("a place stays for as long as it has a tab, and is found again by Home", () => {
  const h = harness();
  h.places.goTo(SHOP);
  h.inUse.add(1);
  h.places.goTo(BANK);
  h.places.goTo(DEPOT);
  // Two projects of one ID, on two servers.
  expect(h.places.all().map(({ at }) => at)).toEqual([null, SHOP, DEPOT]);
  expect(h.links.map(({ dropped }) => dropped)).toEqual([false, false, true, false]);
  const shop = h.places.all()[1]!;
  h.places.goTo(SHOP);
  expect(h.places.home).toBe(shop);
  expect(h.links).toHaveLength(4);
  h.places.goTo(null);
  h.places.sweep();
  expect(h.places.byId(shop.id)).toBe(shop);
  h.inUse.clear();
  h.places.sweep();
  expect(h.places.byId(shop.id)).toBeUndefined();
  expect([shop.isLeft, h.links[1]!.dropped]).toEqual([true, true]);
  // The number of a place is never another's.
  h.places.goTo(SHOP);
  expect(h.places.home.id).toBeGreaterThan(shop.id);
});

test("what a place that was left still says is heard by nobody", () => {
  const h = harness();
  h.places.goTo(SHOP);
  h.places.goTo(BANK);
  h.said.length = 0;
  const [, shop, bank] = h.links;
  shop!.events.onReached(reached("Shop"), false);
  shop!.remote!.ask({ message: null, busy: false });
  shop!.remote!.onAway(AWAY);
  shop!.remote!.onAccount({ account: ann, project: "Shop", writes: true });
  expect([h.said, h.look]).toEqual([[], 0]);
  expect(h.places.home.state).toEqual({ is: "connecting" });
  bank!.remote!.onAccount({ account: ann, project: "Bank", writes: false });
  expect(h.places.home.account).toEqual({ name: "Ann", project: "Bank", writes: false });
});

test("what came of what the person did in a place is told apart from what its link says", () => {
  const h = harness();
  h.places.goTo(SHOP);
  h.said.length = 0;
  // Its last tab may have gone with it: it is told all the same, where the person is.
  h.places.local.report("The file is open elsewhere now: its tab closed.");
  h.links[0]!.events.report("The server stopped.");
  expect(h.said).toEqual([
    "local tell The file is open elsewhere now: its tab closed.",
    "local report The server stopped.",
  ]);
});

test("another sign-in page in front of one place is said there alone", () => {
  const h = harness();
  h.places.goTo(SHOP);
  h.inUse.add(1);
  h.places.goTo(BANK);
  h.links[2]!.now = reached("Bank");
  h.links[2]!.events.onReached(reached("Bank"), false);
  const edge = { step: "edge", since: SINCE, message: "It has a sign-in of its own." } as const;
  h.links[1]!.remote!.onAway(edge);
  // Of one server, and each asked for itself.
  expect(h.places.all().map(({ state }) => state.is)).toEqual(["connecting", "away", "there"]);
  expect(h.places.report()).toMatchObject({ here: BANK, away: null });
  expect(h.said.filter((one) => one.includes(edge.message))).toEqual([
    `${SHOP.project} report ${edge.message}`,
  ]);
});

test("how one place is says nothing of the others", () => {
  const h = harness();
  h.places.goTo(SHOP);
  h.inUse.add(1);
  h.places.goTo(DEPOT);
  h.inUse.add(2);
  const states = () => h.places.all().map(({ state }) => state.is);
  const reach = (index: number, name: string) => {
    h.links[index]!.now = reached(name);
    h.links[index]!.events.onReached(reached(name), false);
  };
  reach(0, "local");
  reach(1, "Shop");
  h.links[2]!.remote!.ask({ message: "Your access ended.", busy: false });
  expect(states()).toEqual(["there", "there", "asks"]);
  h.links[1]!.remote!.onAway(AWAY);
  expect(states()).toEqual(["there", "away", "asks"]);
  // Home is on the other: what is away is not its server.
  expect(h.places.report()).toMatchObject({ here: DEPOT, away: null });
  h.links[1]!.remote!.onAway(null);
  reach(1, "Shop");
  h.links[2]!.remote!.ask(null);
  expect(states()).toEqual(["there", "there", "connecting"]);
  // Its connection ended, before anything says why.
  h.links[1]!.now = null;
  expect(states()).toEqual(["there", "connecting", "connecting"]);
  h.links[0]!.events.onFailed("It cannot start.");
  expect(h.places.local.state).toEqual({ is: "failed", message: "It cannot start." });
});

test("a server that is away is told on the pages of its place, until it is back", () => {
  const h = harness(readRemoteAddress(SHOP_AT));
  const { onAway } = h.links[1]!.remote!;
  onAway(AWAY);
  expect(h.places.report().away).toEqual(AWAY);
  onAway({ step: "server", since: SINCE, message: "Something else does." });
  onAway(null);
  expect(h.places.report().away).toBeNull();
  expect(h.said).toEqual([
    "5a0b report It does not answer.",
    "5a0b withdraw It does not answer.",
    "5a0b report Something else does.",
    "5a0b withdraw Something else does.",
  ]);
});

test("the start waits for this machine's server, not for one elsewhere", async () => {
  const h = harness(readRemoteAddress(SHOP_AT));
  await h.places.start();
  expect(h.links.map(({ at, started }) => [at, started])).toEqual([
    [null, true],
    [SHOP_AT, true],
  ]);
  expect(h.places.home.at).toEqual(SHOP);
});

test("an address that is no project's is told as such, with this machine to go to", () => {
  const h = harness("https://design.example.com is not the address of a project.");
  h.links[1]!.remote!.onAway({ step: "server", since: SINCE, message: "It is not one." });
  expect(h.places.report()).toMatchObject({ here: null, away: { message: "It is not one." } });
  expect(h.places.goTo(null)).toBe(true);
  expect(h.places.report().away).toBeNull();
});

test("a code typed for one place signs in there, and lets in the others of its server", () => {
  const h = harness();
  for (const [index, place] of [SHOP, BANK, DEPOT].entries()) {
    h.places.goTo(place);
    h.inUse.add(index + 1);
    h.links[index + 1]!.remote!.ask({ message: null, busy: false });
  }
  h.said.length = 0;
  const [, , bank] = h.places.all();
  h.places.signIn(bank!.id, "od_new");
  expect(h.said).toEqual([`sign in ${BANK_AT} od_new`]);
  h.links[2]!.remote!.ask(null);
  h.links[2]!.remote!.onAccount({ account: ann, project: "Bank", writes: false });
  expect(h.links.map(({ tried }) => tried)).toEqual([0, 1, 0, 0]);
  // It asks no more: what is typed late goes nowhere.
  h.places.signIn(bank!.id, "od_late");
  h.places.signIn(99, "od_late");
  expect(h.said).toHaveLength(1);
});

test("signing out closes what is open of that server alone, then forgets the token", async () => {
  const h = harness();
  h.places.goTo(DEPOT);
  h.inUse.add(1);
  h.places.goTo(SHOP);
  h.inUse.add(2);
  h.places.goTo(BANK);
  h.leaves = false;
  await h.places.signOut(HOME);
  expect(h.tokens).toEqual({ [HOME]: "od_1", [OTHER]: "od_o" });
  expect(h.places.all()).toHaveLength(4);
  h.leaves = true;
  await h.places.signOut(HOME);
  expect(h.left).toEqual([
    ["5a0b", "7c1d"],
    ["5a0b", "7c1d"],
  ]);
  expect(h.places.report()).toMatchObject({
    here: null,
    servers: [{ origin: HOME, state: { is: "signed-out" } }, { origin: OTHER }],
  });
  expect(h.links.map(({ dropped }) => dropped)).toEqual([false, false, true, true]);
  expect([h.tokens, h.look]).toEqual([{ [OTHER]: "od_o" }, 0]);
});

test("a place signed out of is gone for good, though a design of it is still being opened", async () => {
  const h = harness();
  h.places.goTo(SHOP);
  h.inUse.add(1);
  const shop = h.places.home;
  // Its tabs close, not what it was asked and has not answered.
  const stays = h.places.signOut(HOME);
  const { has } = h.inUse;
  h.inUse.has = () => true;
  await stays;
  expect([shop.isLeft, h.links[1]!.dropped]).toEqual([true, true]);
  h.inUse.has = has;
  expect(h.places.goTo(SHOP)).toBe(true);
  expect(h.places.home).not.toBe(shop);
  expect(h.links).toHaveLength(3);
});

test("a server being left opens nothing in Home meanwhile, and the others do", async () => {
  const h = harness();
  h.places.goTo(SHOP);
  h.inUse.add(1);
  h.places.goTo(null);
  const leaving = h.places.signOut(HOME);
  expect(h.places.goTo(BANK)).toBe(false);
  expect(h.places.goTo(DEPOT)).toBe(true);
  await leaving;
  expect(h.places.home.at).toEqual(DEPOT);
  expect(h.places.all()).toHaveLength(2);
});

test("removing a server takes Home back first, or keeps it all", async () => {
  const h = harness();
  h.places.goTo(SHOP);
  h.leaves = false;
  await h.places.remove(HOME);
  expect(h.store.servers).toHaveLength(2);
  expect(h.places.home.at).toEqual(SHOP);
  h.leaves = true;
  await h.places.remove(HOME);
  expect([h.store.servers.map(({ origin }) => origin), h.store.last]).toEqual([[OTHER], null]);
  expect(h.tokens).toEqual({ [OTHER]: "od_o" });
  expect(h.places.report().here).toBeNull();
});

test("a server the person asks for is tried by every place on it", async () => {
  const h = harness();
  for (const [index, place] of [SHOP, BANK, DEPOT].entries()) {
    h.places.goTo(place);
    h.inUse.add(index + 1);
  }
  const tried = () => h.links.map((link) => link.tried);
  await h.places.tryNow(HOME);
  expect(tried()).toEqual([0, 1, 1, 0]);
  h.places.wake();
  expect(h.links.map(({ woken }) => woken)).toEqual([0, 1, 1, 1]);
});

test("a code is told of, then adds its server, and lets in the place that waits there", async () => {
  const h = harness();
  h.store.remove(HOME);
  h.store.remove(OTHER);
  // The system may ask the person for its keeper: not before something is to be kept.
  expect(h.places.report().keeps).toBeNull();
  expect(await h.places.code(given(HOME), false)).toEqual({ is: "good", invitation: INVITATION });
  expect(h.places.report()).toMatchObject({ keeps: true, servers: [] });
  expect(h.tokens[HOME]).toBe("od_1");
  expect(await h.places.code(given(HOME), true)).toEqual({ is: "in" });
  expect(h.tokens[HOME]).toBe("od_2");
  expect(h.places.report().servers).toMatchObject([
    { origin: HOME, state: { is: "in", name: "Ann" }, projects: ann.projects },
  ]);
  h.places.goTo(SHOP);
  expect(await h.places.code(given(HOME), true)).toEqual({ is: "in" });
  expect(h.links[1]!.tried).toBe(1);
  expect(await h.links[1]!.remote!.enter("4HN80VC5RJ2D")).toEqual({ is: "in" });
});

test("a server whose secrets stay on the disk is told of, and stays", async () => {
  const h = harness();
  h.stuck = true;
  await h.places.remove(HOME);
  expect(h.store.servers).toHaveLength(2);
  h.places.goTo(SHOP);
  h.said.length = 0;
  await h.places.signOut(HOME);
  expect(h.said.filter((said) => said.includes("still on"))).toHaveLength(1);
  expect(h.places.report().here).toBeNull();
});

test("a design of another place opens with Home where it is", () => {
  const h = harness();
  h.places.openDesign(SHOP, "card");
  expect(h.said).toEqual([`projects-open card at ${SHOP_AT}`]);
  expect([h.places.home, h.links[1]!.started]).toEqual([h.places.local, true]);
  h.links[1]!.events.onReached(reached("Shop"), false);
  // What its server does later is said by its tab.
  h.links[1]!.remote!.onAway(AWAY);
  expect(h.places.home).toBe(h.places.local);
  expect(h.store.last).toBeNull();
  // The next one is of the same place.
  h.links[1]!.remote!.onAway(null);
  h.places.openDesign(SHOP, "page");
  h.places.openDesign(null, "mine");
  expect(h.said.slice(-2)).toEqual([
    `projects-open page at ${SHOP_AT}`,
    "projects-open mine at null",
  ]);
  expect(h.links).toHaveLength(2);
});

test("what stands before a design of another place shows in Home, which goes there", () => {
  for (const [stand, is] of [
    [(link: Link) => link.remote!.onAway(AWAY), "away"],
    [(link: Link) => link.remote!.ask({ message: null, busy: false }), "asks"],
  ] as const) {
    const h = harness();
    h.places.openDesign(SHOP, "card");
    stand(h.links[1]!);
    expect(h.places.home.at).toEqual(SHOP);
    expect(h.places.home.state.is).toBe(is);
    // Once: the person may go elsewhere since.
    h.places.goTo(null);
    stand(h.links[1]!);
    expect(h.places.home).toBe(h.places.local);
    // Asked for again as it is, it shows at once; away, nothing is left to open later.
    h.said.length = 0;
    h.places.openDesign(SHOP, "card");
    expect(h.places.home.at).toEqual(SHOP);
    expect(h.said.some((one) => one.startsWith("projects-open"))).toBe(is === "asks");
  }
});

test("a server being left opens no design meanwhile", async () => {
  const h = harness();
  h.places.goTo(SHOP);
  h.places.goTo(null);
  const leaving = h.places.signOut(HOME);
  h.places.openDesign(DEPOT, "theirs");
  await leaving;
  expect(h.said.at(-1)).toBe(`projects-open theirs at ${OTHER}/projects/5a0b`);
});

test("a name and a pin are of this device, and go with their server", async () => {
  const h = harness();
  h.places.mark(HOME, { label: "Studio", pinned: true });
  h.places.mark(null, { label: "Laptop", pinned: false });
  expect(h.places.report().machine).toEqual({
    label: "Laptop",
    pinned: false,
    state: "connecting",
  });
  expect(h.places.report().servers[0]).toMatchObject({ label: "Studio", pinned: true });
  await h.places.signOut(HOME);
  expect(h.places.report().servers[0]).toMatchObject({ label: "Studio", pinned: true });
  await h.places.remove(HOME);
  expect(h.places.report().servers.map(({ origin }) => origin)).toEqual([OTHER]);
});
