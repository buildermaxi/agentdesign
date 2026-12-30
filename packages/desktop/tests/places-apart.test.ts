// Two projects of one server open at once in a window, whose designs have the same IDs (a copied file
// keeps them), while what was asked of the first is still on its way (#108). The real links, places,
// tabs and requests of the window, on a server of the test's that answers when it is told to.

import {
  type Account,
  type CachedFontFace,
  type ProjectEntry,
  HOST_EVENTS_PATH,
  HOST_PATH,
  hostActionPath,
  hostListPath,
  listedThumbnailPath,
  type MainMessage,
  SCHEMA_VERSION,
  SESSION_PATH,
  snapshotPath,
  SYNC_PROTOCOLS,
  thumbnailPath,
} from "@opendesign/core";
import { remoteAddress } from "@opendesign/server";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createPageRequests } from "../src/page-requests.ts";
import type { PlaceAgents } from "../src/place-agents.ts";
import { createPlaces, type Place, type Places } from "../src/places.ts";
import { createRemoteLink } from "../src/remote-link.ts";
import { placeOrigin, RENDERER_ORIGIN, rendererHandler } from "../src/renderer-protocol.ts";
import type { ServerLink } from "../src/server-link.ts";
import { createTabs } from "../src/tabs.ts";
import { fakeCredentials } from "./fake-credentials.ts";
import { fakeStore } from "./fake-store.ts";

const SHOP = "5a0b";
const BANK = "7c1d";
const DOCUMENT = "a5b7bbf4-8a17-49f1-ae1e-b2f3c10321e7";
/** The same in both projects, up to the view: a server's own IDs do not tell two projects apart. */
const SNAPSHOT = snapshotPath({
  environment: "e",
  document: DOCUMENT,
  generation: 1,
  view: "v",
});
const THUMBNAIL = "ab".repeat(32);
const ann: Account = {
  id: "a1",
  name: "Ann",
  expiresAt: "2027-03-28T12:00:00.000Z",
  projects: [
    { id: SHOP, name: "Shop", writes: true },
    { id: BANK, name: "Bank", writes: false },
  ],
};

let server: Server;
let origin: string;
/** Answers of the Shop, kept until they are let go: what each was asked. */
let held: { target: string; answer(): void }[];
let holds: boolean;
/** What both projects list. */
let files: ProjectEntry[];
/** Nothing answers any more. */
let refuses: boolean;
let asked: string[];

function answer(req: IncomingMessage, res: ServerResponse): void {
  const url = req.url ?? "";
  asked.push(url);
  if (refuses) return void req.socket.destroy();
  const project = url.startsWith(`/projects/${BANK}`) ? "Bank" : "Shop";
  const target = url.replace(/^\/projects\/[0-9a-f]+/, "");
  const give = (value: unknown) => {
    const send = () => {
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    };
    if (holds && project === "Shop") held.push({ target, answer: send });
    else send();
  };
  if (target === HOST_EVENTS_PATH) return void res.writeHead(200).write(":\n\n");
  // Of the server, not of a project: never held.
  if (req.headers.authorization === undefined) {
    const refused = { jsonrpc: "2.0", error: { message: "Not signed in." } };
    return void res.writeHead(401).end(JSON.stringify(refused));
  }
  if (target === SESSION_PATH) return void res.end(JSON.stringify(ann));
  if (target === HOST_PATH) {
    return give({
      name: "agentdesign",
      version: "0.1.0",
      protocols: SYNC_PROTOCOLS,
      schema: SCHEMA_VERSION,
      environment: project,
      kind: "project",
      folder: project,
    });
  }
  if (target === hostListPath("files"))
    return give({ folder: project, home: "/", projects: files });
  if (target === thumbnailPath(THUMBNAIL)) {
    return void res.writeHead(200, { "content-type": "image/png" }).end(project);
  }
  if (target === hostListPath("fonts")) return give([{ family: project }]);
  if (target === hostListPath("agents")) return give({ agents: [], calls: [] });
  const id = project === "Shop" ? SHOP : BANK;
  const document = { id: DOCUMENT, path: `opendesign://${id}/${DOCUMENT}/card.opendesign` };
  if (target === hostActionPath("new")) return give({ ok: true, document });
  if (target === hostActionPath("open")) return give({ ok: true, document });
  give({ from: project });
}

beforeEach(async () => {
  [held, asked, holds, files, refuses] = [[], [], false, [], false];
  server = createServer(answer);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterEach(async () => {
  await new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
});

async function until(holdsNow: () => boolean): Promise<void> {
  // oxlint-disable-next-line no-await-in-loop -- one look after the other
  while (!holdsNow()) await Bun.sleep(2);
}

/** A window whose Home lists the Shop. */
function startWindow() {
  const fake = fakeCredentials({ [origin]: "od_ann", "https://other.example": "od_other" });
  const said: string[] = [];
  const home: MainMessage[] = [];
  const store = fakeStore([{ origin, projects: ann.projects }]);
  const nameOf = (place: Place) => (place.at?.project === SHOP ? "Shop" : "Bank");
  /** Each page, by its tab, with what it was told. */
  const pages = new Map<number, string[]>();
  const tabs = createTabs<string[], Place>({
    places: () => places.all(),
    prepare: () => () => undefined,
    createPage({ id }) {
      const told: string[] = [];
      pages.set(id, told);
      return {
        page: told,
        settle: async () => null,
        release: () => undefined,
        report: (message) => void told.push(message),
        withdraw: () => undefined,
        destroy: () => void pages.delete(id),
      };
    },
    onShow: () => undefined,
    onChange: () => undefined,
    report: (message) => void said.push(message),
  });
  const places: Places = createPlaces({
    store,
    credentials: fake.credentials,
    look: async () => ({ ok: true, account: ann }),
    invitation: () => {
      throw new Error("No code is given here.");
    },
    first: remoteAddress(origin, SHOP),
    local: () =>
      ({
        now: null,
        remote: false,
        start: async () => undefined,
        quit: async () => ({ ok: true }),
      }) as unknown as ServerLink,
    remote: (options) => createRemoteLink({ ...options, retryMs: 5 }),
    equip: (place) => ({
      requests: createPageRequests({
        link: place.link,
        project: place.at?.project ?? null,
        isLeft: () => place.isLeft,
        pickImageFile: async () => null,
        chooseFolder: async () => null,
        reveal: () => undefined,
        openPath: (path) => void place.tabs.open(path),
        home: (message) => places.home === place && void home.push(message),
        report: place.report,
        onListed: (report) => places.lists.heard(place.at, report),
      }),
      tabs: tabs.of(place),
      agents: { close: () => undefined } as PlaceAgents,
    }),
    events: {
      onReached: (place, { environment }) =>
        void said.push(`${nameOf(place)} reached ${environment}`),
      onChanged: () => undefined,
      onFailed: (place, message) => void said.push(`${nameOf(place)} ${message}`),
      report: (place, message) => void said.push(`${nameOf(place)} ${message}`),
      tell: (place, message) => void said.push(`${nameOf(place)} ${message}`),
      withdraw: () => undefined,
    },
    leave: (leaving) => tabs.leaveAll(leaving),
    say: (message) => void said.push(message),
    onHome: () => undefined,
    onChange: () => undefined,
    onLists: () => undefined,
  });
  const read = rendererHandler("/none", {
    server: (id) => (id === null ? places.home : places.byId(id))?.link.now?.client ?? null,
    listed: (place, hash) => places.lists.thumbnail(place, hash),
  });
  /** What a page of `place` reads, or the window's own with `null`. */
  const get = async (place: Place | null, target: string) => {
    const from = place === null ? RENDERER_ORIGIN : placeOrigin(place.id);
    const answered = await read(new Request(from + target));
    return answered.status === 200 ? ((await answered.json()) as unknown) : answered.status;
  };
  return { ...fake, places, tabs, pages, said, home, read, get, shop: places.home };
}

test("what the first project still answers changes nothing of the second, both being open", async () => {
  const w = startWindow();
  await w.places.start();
  await until(() => w.shop.link.now !== null);
  expect(await w.shop.tabs.open(`opendesign://${SHOP}/${DOCUMENT}/card.opendesign`)).toBe(true);
  holds = true;
  w.shop.requests.listHome();
  const late = {
    fonts: w.shop.requests.fonts() as Promise<CachedFontFace[] | null>,
    agents: w.shop.requests.agents(),
    made: w.shop.tabs.create(),
    text: w.get(w.shop, SNAPSHOT),
  };
  await until(() => held.length === 5);

  expect(w.places.goTo({ origin, project: BANK })).toBe(true);
  const bank = w.places.home;
  await until(() => bank.link.now !== null);
  expect(await bank.tabs.open(`opendesign://${BANK}/${DOCUMENT}/card.opendesign`)).toBe(true);
  // The Shop is slow, and the Bank is not.
  expect(await w.get(bank, SNAPSHOT)).toEqual({ from: "Bank" });
  expect(await w.get(null, SNAPSHOT)).toEqual({ from: "Bank" });
  bank.requests.listHome();
  await until(() => w.home.length > 0);
  const before = [...w.said];
  w.tabs.activate(w.tabs.list()[1]!.id);
  for (const one of held) one.answer();

  // Each page has what it asked, of its own project, though the names were the same.
  expect(await late.text).toEqual({ from: "Shop" });
  expect(await late.fonts).toEqual([{ family: "Shop" }] as never);
  expect(await late.agents).toEqual({ agents: [], calls: [] });
  expect(await late.made).toBe(true);
  await Bun.sleep(20);
  expect(w.home).toMatchObject([{ type: "projects", report: { folder: "Bank" } }]);
  expect(w.said).toEqual(before);
  expect(w.said).toEqual(["Shop reached Shop", "Bank reached Bank"]);
  expect(w.tabs.list().map(({ place, document }) => [place.at?.project, document])).toEqual([
    [SHOP, DOCUMENT],
    [BANK, DOCUMENT],
  ]);
  expect(asked.filter((url) => url.endsWith(hostActionPath("new")))).toEqual([
    `/projects/${SHOP}${hostActionPath("new")}`,
  ]);
  for (const place of w.places.all()) void place.link.quit([]);
});

test("a page whose place was left reads nothing, whatever Home lists since", async () => {
  const w = startWindow();
  await w.places.start();
  await until(() => w.shop.link.now !== null);
  holds = true;
  const late = [w.shop.requests.fonts(), w.shop.requests.agents()];
  await until(() => held.length === 2);
  w.places.goTo({ origin, project: BANK });
  await until(() => w.places.home.link.now !== null);
  expect(w.shop.isLeft).toBe(true);
  for (const one of held) one.answer();
  expect(await Promise.all(late)).toEqual([null, null]);
  expect(await w.get(w.shop, SNAPSHOT)).toBe(503);
  expect(await w.shop.tabs.open(`opendesign://${SHOP}/${DOCUMENT}/card.opendesign`)).toBe(false);
  void w.places.home.link.quit([]);
});

test("a look at the first project still on its way signs nobody in, nor out, of the second", async () => {
  const w = startWindow();
  holds = true;
  void w.places.start();
  await until(() => held.length > 0);
  expect(w.places.goTo({ origin, project: BANK })).toBe(true);
  await until(() => w.places.home.link.now !== null);
  for (const one of held) one.answer();
  await Bun.sleep(20);
  expect(w.said).toEqual(["Bank reached Bank"]);
  expect(w.places.home.account).toMatchObject({ project: "Bank", writes: false });
  expect(w.tokens[origin]).toBe("od_ann");
  void w.places.home.link.quit([]);
});

test("what Home saw of a server shows while it is away, and is forgotten with the access", async () => {
  files = [
    {
      path: `opendesign://${SHOP}/${DOCUMENT}/card.opendesign`,
      name: "card",
      modified: null,
      opened: null,
      pages: 1,
      missing: false,
      empty: false,
      thumbnail: THUMBNAIL,
    },
  ];
  const w = startWindow();
  await w.places.start();
  await until(() => w.shop.link.now !== null);
  w.shop.requests.listHome();
  await until(() => w.home.length > 0);
  const path = listedThumbnailPath({ origin, project: SHOP }, THUMBNAIL);
  const picture = async () => {
    const answered = await w.read(new Request(RENDERER_ORIGIN + path));
    return answered.status === 200 ? answered.text() : answered.status;
  };
  expect(await picture()).toBe("Shop");
  // The page of a document has one place, and asks for none by name.
  expect(await w.get(w.shop, path)).toBe(404);
  expect(w.places.lists.report()).toEqual([]);

  refuses = true;
  server.closeAllConnections();
  await until(() => w.shop.state.is === "away");
  const [kept] = w.places.lists.report();
  expect(kept).toMatchObject({ state: "away", designs: [{ name: "card", thumbnail: THUMBNAIL }] });
  expect(await picture()).toBe("Shop");
  await w.places.signOut(origin);
  expect(w.places.lists.report()).toEqual([]);
  expect(await picture()).toBe(404);
});

test("a design asked for on a server that is away does not open once it is back", async () => {
  const w = startWindow();
  await w.places.start();
  await until(() => w.shop.link.now !== null);
  refuses = true;
  server.closeAllConnections();
  const path = `opendesign://${BANK}/${DOCUMENT}/card.opendesign`;
  w.places.openDesign({ origin, project: BANK }, path);
  await until(() => w.places.home.at?.project === BANK && w.places.home.state.is === "away");
  await Bun.sleep(20);
  refuses = false;
  await until(() => w.places.home.link.now !== null);
  await Bun.sleep(50);
  expect(w.tabs.list()).toEqual([]);
  expect(asked.filter((url) => url.endsWith(hostActionPath("open")))).toEqual([]);
  // Asked for now, it opens.
  w.places.openDesign({ origin, project: BANK }, path);
  await until(() => w.tabs.list().length === 1);
  for (const place of w.places.all()) void place.link.quit([]);
});
