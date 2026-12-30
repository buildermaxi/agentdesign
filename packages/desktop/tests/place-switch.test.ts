// A window that goes from one project of a server to another, whose designs have the same IDs (a copied
// file keeps them), while what it asked of the first is still on its way. The real links, places and
// requests of the window, on a server of the test's that answers when it is told to.

import {
  type Account,
  type CachedFontFace,
  HOST_EVENTS_PATH,
  HOST_PATH,
  hostActionPath,
  hostListPath,
  type MainMessage,
  SCHEMA_VERSION,
  SESSION_PATH,
  snapshotPath,
  SYNC_PROTOCOLS,
} from "@opendesign/core";
import { remoteAddress } from "@opendesign/server";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createPageRequests } from "../src/page-requests.ts";
import type { PlacesStore } from "../src/places-store.ts";
import { createPlaces } from "../src/places.ts";
import { createRemoteLink } from "../src/remote-link.ts";
import { RENDERER_ORIGIN, rendererHandler } from "../src/renderer-protocol.ts";
import type { ServerLink } from "../src/server-link.ts";
import { fakeCredentials } from "./fake-credentials.ts";

const SHOP = "5a0b";
const BANK = "7c1d";
/** The same in both projects, up to the view: a server's own IDs do not tell two projects apart. */
const SNAPSHOT = snapshotPath({
  environment: "e",
  document: "a5b7bbf4-8a17-49f1-ae1e-b2f3c10321e7",
  generation: 1,
  view: "v",
});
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
let asked: string[];

function answer(req: IncomingMessage, res: ServerResponse): void {
  const url = req.url ?? "";
  asked.push(url);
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
  if (target === SESSION_PATH) {
    if (req.headers.authorization !== undefined) return void res.end(JSON.stringify(ann));
    const refused = { jsonrpc: "2.0", error: { message: "Not signed in." } };
    return void res.writeHead(401).end(JSON.stringify(refused));
  }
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
  if (target === hostListPath("files")) return give({ folder: project, home: "/", projects: [] });
  if (target === hostListPath("fonts")) return give([{ family: project }]);
  if (target === hostListPath("agents")) return give({ agents: [], calls: [] });
  if (target === hostActionPath("new")) return give({ ok: true, path: `opendesign://${project}` });
  give({ from: project });
}

beforeEach(async () => {
  [held, asked, holds] = [[], [], false];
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

/** A window on the Shop. */
function startWindow() {
  const fake = fakeCredentials({ [origin]: "od_ann", "https://other.example": "od_other" });
  const said: string[] = [];
  const home: MainMessage[] = [];
  const store: PlacesStore = {
    servers: [{ origin, projects: ann.projects }],
    last: null,
    keep: () => undefined,
    remove: () => undefined,
    open: () => undefined,
  };
  const places = createPlaces({
    store,
    credentials: fake.credentials,
    look: async () => ({ ok: true, account: ann }),
    invitation: () => {
      throw new Error("No code is given here.");
    },
    first: remoteAddress(origin, SHOP),
    local: () => ({}) as ServerLink,
    remote: (options) => createRemoteLink({ ...options, retryMs: 5 }),
    events: {
      onReached: ({ environment }) => void said.push(`reached ${environment}`),
      onChanged: () => undefined,
      onFailed: (message) => void said.push(message),
      report: (message) => void said.push(message),
      withdraw: () => undefined,
    },
    ask: (place, ask) => void (ask !== null && said.push(`ask ${place}`)),
    onAccount: ({ project, writes }) => void said.push(`${project} ${writes}`),
    leave: async () => true,
    onArrived: () => requests.forget(),
    onChange: () => undefined,
  });
  const requests = createPageRequests({
    link: () => places.link,
    pickImageFile: async () => null,
    chooseFolder: async () => null,
    reveal: () => undefined,
    openPath: () => undefined,
    home: (message) => void home.push(message),
    report: (message) => void said.push(message),
  });
  const read = rendererHandler("/none", () => places.link.now?.client ?? null);
  const get = async (target: string) =>
    (await (await read(new Request(RENDERER_ORIGIN + target))).json()) as unknown;
  return { ...fake, places, requests, said, home, get };
}

test("what the first project still answers changes nothing of the second", async () => {
  const w = startWindow();
  await w.places.start();
  expect(w.said).toEqual(["Shop true", "reached Shop"]);
  holds = true;
  w.requests.listHome();
  const late = {
    fonts: w.requests.fonts() as Promise<CachedFontFace[] | null>,
    agents: w.requests.agents(),
    made: w.requests.act("new", {}),
    text: w.get(SNAPSHOT),
  };
  await until(() => held.length === 5);

  expect(await w.places.goTo({ origin, project: BANK })).toBe(true);
  await until(() => w.places.link.now !== null);
  const text = await w.get(SNAPSHOT);
  w.requests.listHome();
  await until(() => w.home.length > 0);
  const [before, credentials] = [[...w.said], { ...w.tokens }];
  for (const one of held) one.answer();

  // The Bank's design is the Bank's, though the same names were asked for of both.
  expect(text).toEqual({ from: "Bank" });
  expect(await late.text).toEqual({ from: "Shop" });
  expect([await late.fonts, await late.agents]).toEqual([null, null]);
  // Made where it was asked, once: it is told, and nothing of it is asked of the Bank.
  expect(await late.made).toMatchObject({ ok: true, path: "opendesign://Shop" });
  await Bun.sleep(20);
  expect(w.home).toMatchObject([{ type: "projects", report: { folder: "Bank" } }]);
  expect(w.said).toEqual(before);
  expect(w.said).toEqual(["Shop true", "reached Shop", "Bank false", "reached Bank"]);
  expect(w.tokens).toEqual(credentials);
  expect(asked.filter((url) => url.endsWith(hostActionPath("new")))).toEqual([
    `/projects/${SHOP}${hostActionPath("new")}`,
  ]);
  await w.places.link.quit([]);
});

test("a look at the first project still on its way signs nobody in, nor out, of the second", async () => {
  const w = startWindow();
  holds = true;
  void w.places.start();
  await until(() => held.length > 0);
  expect(await w.places.goTo({ origin, project: BANK })).toBe(true);
  await until(() => w.places.link.now !== null);
  for (const one of held) one.answer();
  await Bun.sleep(20);
  expect(w.said).toEqual(["Bank false", "reached Bank"]);
  expect(w.tokens[origin]).toBe("od_ann");
  await w.places.link.quit([]);
});
