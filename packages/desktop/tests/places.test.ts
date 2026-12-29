import type { Account, RemotePlace } from "@opendesign/core";
import { readRemoteAddress, type RemoteAddress } from "@opendesign/server";
import { expect, test } from "bun:test";
import type { PlacesStore } from "../src/places-store.ts";
import { createPlaces, type LinkEvents } from "../src/places.ts";
import type { RemoteLink, RemoteLinkOptions } from "../src/remote-link.ts";
import type { Reached, ServerLink } from "../src/server-link.ts";
import { fakeCredentials } from "./fake-credentials.ts";

const HOME = "https://design.example.com";
const SHOP: RemotePlace = { origin: HOME, project: "5a0b" };
const SINCE = "2026-12-29T14:32:00.000Z";
const BANK: RemotePlace = { origin: HOME, project: "7c1d" };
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
const given = (origin: string) => ({
  origin,
  code: "4HN80VC5RJ2D",
  clientId: "",
  clientSecret: "",
});

type Link = {
  /** Where it is: `null` for this machine. */
  at: string | null;
  events: LinkEvents;
  remote: RemoteLinkOptions | null;
  first: boolean;
  started: boolean;
  tried: number;
  dropped: boolean;
};

function harness(first: RemoteAddress | string | null = null) {
  const fake = fakeCredentials({ [HOME]: "od_1" });
  const said: string[] = [];
  const links: Link[] = [];
  let kept = [{ origin: HOME, projects: ann.projects }];
  let last: RemotePlace | null = null;
  const store: PlacesStore = {
    get servers() {
      return kept;
    },
    get last() {
      return last;
    },
    keep: (server) => void (kept = [server]),
    remove: (origin) => void (kept = kept.filter((one) => one.origin !== origin)),
    open: (place) => void (last = place),
  };
  const make = (link: Omit<Link, "started" | "tried" | "dropped">): ServerLink => {
    const made = Object.assign(link, { started: false, tried: 0, dropped: false });
    links.push(made);
    return {
      now: link.remote === null ? ({ owned: true } as Reached) : null,
      joined: link.remote !== null,
      remote: link.remote !== null,
      reach: async () => null,
      start: async () => void (made.started = true),
      shown: () => undefined,
      installedFonts: () => undefined,
      quit: async () => ({ ok: true }),
      drop: () => void (made.dropped = true),
    };
  };
  const h = Object.assign(fake, { said, links, store, leaves: true, look: 0 });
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
    local: (events, isFirst) => make({ at: null, events, remote: null, first: isFirst }),
    remote(options) {
      const { address } = options;
      const at = typeof address === "string" ? address : address.base;
      const link = make({ at, events: options as never, remote: options, first: false });
      return Object.assign(link, {
        signIn: async (token: string) => void said.push(`sign in ${token}`),
        tryNow: () => void links.at(-1)!.tried++,
      }) as RemoteLink;
    },
    events: {
      onReached: () => void said.push("reached"),
      onChanged: (list) => void said.push(`changed ${list}`),
      onFailed: (message) => void said.push(`failed ${message}`),
      report: (message) => void said.push(`report ${message}`),
      withdraw: (message) => void said.push(`withdraw ${message}`),
    },
    ask: (place) => void said.push(`ask ${place}`),
    onAccount: ({ name, project }) => void said.push(`${name} in ${project}`),
    leave: async () => h.leaves,
    onArrived: () => void said.push("arrived"),
    onChange: () => undefined,
  });
  return Object.assign(h, { places });
}

test("the window goes to a project and back, on another link each time", async () => {
  const h = harness();
  expect(h.places.report()).toMatchObject({ here: null, away: null, ends: true, leaving: false });
  const going = h.places.goTo(SHOP);
  expect(h.places.report().leaving).toBe(true);
  expect(await h.places.goTo(BANK)).toBe(false);
  expect(await going).toBe(true);
  expect(h.links.map(({ at, started }) => [at, started])).toEqual([
    [null, false],
    [`${HOME}/projects/5a0b`, true],
  ]);
  expect(h.said).toEqual(["arrived"]);
  expect(h.links.map(({ dropped }) => dropped)).toEqual([true, false]);
  expect(h.store.last).toEqual(SHOP);
  expect(h.places.report()).toMatchObject({ here: { ...SHOP, name: "Shop" }, ends: false });
  // It is there already.
  expect(await h.places.goTo({ ...SHOP })).toBe(false);
  expect(await h.places.goTo(null)).toBe(true);
  expect(h.store.last).toBeNull();
  // `--join` names a server for the first start alone.
  expect(h.links.map(({ first }) => first)).toEqual([true, false, false]);
});

test("what a former place still says is heard by nobody", async () => {
  const h = harness();
  await h.places.goTo(SHOP);
  await h.places.goTo(BANK);
  h.said.length = 0;
  const [local, shop, bank] = h.links;
  local!.events.onReached({} as Reached, false);
  local!.events.report("late");
  shop!.remote!.ask({ message: null, busy: false });
  shop!.remote!.onAway({ step: "network", since: SINCE, message: "late" });
  shop!.remote!.onAccount({ account: ann, project: "Shop", writes: true });
  expect(h.said).toEqual([]);
  expect(h.places.away).toBeNull();
  bank!.remote!.onAccount({ account: ann, project: "Bank", writes: false });
  expect(h.said).toEqual(["Ann in Bank"]);
});

test("a file that cannot be saved keeps the window where it is", async () => {
  const h = harness();
  h.leaves = false;
  expect(await h.places.goTo(SHOP)).toBe(false);
  expect(h.links).toHaveLength(1);
  expect([h.said, h.store.last]).toEqual([[], null]);
  expect(h.places.report()).toMatchObject({ here: null, leaving: false });
  await h.places.remove(HOME);
  expect(h.store.servers).toEqual([]);
});

test("a server that is away is told, until it is back", () => {
  const at = readRemoteAddress(`${HOME}/projects/5a0b`);
  const h = harness(at);
  const { onAway } = h.links[0]!.remote!;
  const away = { step: "network", since: SINCE, message: "It does not answer." } as const;
  onAway(away);
  expect(h.places.report().away).toEqual(away);
  onAway({ step: "server", since: SINCE, message: "Something else does." });
  onAway(null);
  expect(h.places.report().away).toBeNull();
  expect(h.said).toEqual([
    "report It does not answer.",
    "withdraw It does not answer.",
    "report Something else does.",
    "withdraw Something else does.",
  ]);
});

test("an address that is no project's is told as such, with this machine to go to", async () => {
  const h = harness("https://design.example.com is not the address of a project.");
  h.links[0]!.remote!.onAway({ step: "server", since: SINCE, message: "It is not one." });
  expect(h.places.report()).toMatchObject({ here: null, away: { message: "It is not one." } });
  expect(await h.places.goTo(null)).toBe(true);
  expect(h.places.report().away).toBeNull();
});

test("signing out goes back to this machine, then forgets the token alone", async () => {
  const h = harness();
  await h.places.goTo(SHOP);
  h.leaves = false;
  await h.places.signOut();
  expect(h.tokens).toEqual({ [HOME]: "od_1" });
  h.leaves = true;
  await h.places.signOut();
  expect(h.places.report()).toMatchObject({
    here: null,
    servers: [{ origin: HOME, state: { is: "signed-out" } }],
  });
  expect([h.tokens, h.look]).toEqual([{}, 0]);
});

test("removing the server the window is on takes the window back first", async () => {
  const h = harness();
  await h.places.goTo(SHOP);
  h.leaves = false;
  await h.places.remove(HOME);
  expect(h.store.servers).toHaveLength(1);
  h.leaves = true;
  await h.places.remove(HOME);
  expect([h.store.servers, h.tokens, h.store.last]).toEqual([[], {}, null]);
  expect(h.places.report().here).toBeNull();
});

test("what the person changes for a server is tried by the window on it too", async () => {
  const h = harness();
  await h.places.goTo(SHOP);
  await h.places.tryNow(HOME);
  expect(h.links[1]!.tried).toBe(1);
  expect(await h.places.servers.setAccess(HOME, "id", "s3cret")).toBeNull();
  expect(h.links[1]!.tried).toBe(2);
});

test("a code is told of, then adds its server, and lets in the window that waits there", async () => {
  const h = harness();
  h.store.remove(HOME);
  // The system may ask the person for its keeper: not before something is to be kept.
  expect(h.places.report().keeps).toBeNull();
  expect(await h.places.code(given(HOME), false)).toEqual({ is: "good", invitation: INVITATION });
  expect(h.places.report()).toMatchObject({ keeps: true, servers: [] });
  expect(h.tokens).toEqual({ [HOME]: "od_1" });
  expect(await h.places.code(given(HOME), true)).toEqual({ is: "in" });
  expect(h.tokens).toEqual({ [HOME]: "od_2" });
  expect(h.places.report().servers).toMatchObject([
    { origin: HOME, state: { is: "in", name: "Ann" }, projects: ann.projects },
  ]);
  await h.places.goTo(SHOP);
  expect(await h.places.code(given(HOME), true)).toEqual({ is: "in" });
  expect(h.links[1]!.tried).toBe(1);
  expect(await h.links[1]!.remote!.enter("4HN80VC5RJ2D")).toEqual({ is: "in" });
});

test("a server whose secrets stay on the disk is told of, and stays", async () => {
  const h = harness();
  h.stuck = true;
  await h.places.remove(HOME);
  expect(h.store.servers).toHaveLength(1);
  await h.places.goTo(SHOP);
  h.said.length = 0;
  await h.places.signOut();
  expect(h.said.filter((said) => said.includes("still on"))).toHaveLength(1);
  expect(h.places.report().here).toBeNull();
});
