import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlacesStore } from "../src/places-store.ts";
import { NO_MARK } from "./fake-store.ts";

let folder: string;
let path: string;
beforeEach(async () => {
  folder = await fs.mkdtemp(join(tmpdir(), "opendesign-places-"));
  path = join(folder, "sub/places.json");
});
afterEach(() => fs.rm(folder, { recursive: true, force: true }));

const shop = { id: "5a0b", name: "Shop", writes: true };
const HOME = "https://design.example.com";
const LAB = "https://lab.example.com";

test("the servers and the last place are there at the next start", () => {
  const store = createPlacesStore(path);
  expect([store.servers, store.last]).toEqual([[], null]);
  store.keep({ origin: HOME, projects: [] });
  store.keep({ origin: LAB, projects: [] });
  store.keep({ origin: HOME, projects: [shop] });
  store.open({ origin: HOME, project: "5a0b" });
  const next = createPlacesStore(path);
  expect(next.servers).toEqual([
    { origin: HOME, projects: [shop], ...NO_MARK },
    { origin: LAB, projects: [], ...NO_MARK },
  ]);
  expect(next.last).toEqual({ origin: HOME, project: "5a0b" });
});

test("a server removed is gone, and is no longer the place to start on", () => {
  const store = createPlacesStore(path);
  store.keep({ origin: HOME, projects: [shop] });
  store.keep({ origin: LAB, projects: [] });
  store.open({ origin: HOME, project: "5a0b" });
  store.remove(LAB);
  expect(createPlacesStore(path).last).not.toBeNull();
  store.remove(HOME);
  const next = createPlacesStore(path);
  expect([next.servers, next.last]).toEqual([[], null]);
});

test("a file that makes no sense is no server, and one bad entry takes no other with it", async () => {
  const store = createPlacesStore(path);
  store.keep({ origin: HOME, projects: [shop] });
  await fs.writeFile(
    path,
    JSON.stringify({
      servers: [
        { origin: "http://design.example.com", projects: [] },
        null,
        { origin: LAB, projects: "x" },
        { origin: LAB, projects: [] },
      ],
      last: { origin: LAB },
    }),
  );
  const next = createPlacesStore(path);
  expect([next.servers, next.last]).toEqual([[{ origin: LAB, projects: [], ...NO_MARK }], null]);
  await fs.writeFile(path, "[");
  expect(createPlacesStore(path).servers).toEqual([]);
});

test("an address nothing can be at is no server, nor the place to start on", async () => {
  const project = "5a0b";
  for (const origin of ["https://design.example.com:99999", "https://[::::]"]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await fs.mkdir(join(folder, "sub"), { recursive: true });
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await fs.writeFile(
      path,
      JSON.stringify({ servers: [{ origin, projects: [] }], last: { origin, project } }),
    );
    const store = createPlacesStore(path);
    expect([store.servers, store.last]).toEqual([[], null]);
  }
});

test("a name and a pin stay with their environment, and go with its server", async () => {
  const store = createPlacesStore(path);
  store.keep({ origin: HOME, projects: [] });
  store.mark(HOME, { label: "Studio", pinned: true });
  store.mark(null, { label: "Laptop", pinned: false });
  store.mark(LAB, { label: "Nobody", pinned: true });
  // What the server says next is not about them.
  store.keep({ origin: HOME, projects: [shop] });
  const next = createPlacesStore(path);
  expect(next.servers).toEqual([{ origin: HOME, projects: [shop], label: "Studio", pinned: true }]);
  expect(next.machine).toEqual({ label: "Laptop", pinned: false });
  next.remove(HOME);
  expect(await fs.readFile(path, "utf8")).not.toContain("Studio");
  next.keep({ origin: HOME, projects: [] });
  expect(createPlacesStore(path).servers).toEqual([{ origin: HOME, projects: [], ...NO_MARK }]);
});

test("a name that cannot be one is none, and takes no server with it", async () => {
  await fs.mkdir(join(folder, "sub"), { recursive: true });
  const servers = [{ origin: HOME, projects: [], label: "x".repeat(61), pinned: "yes" }];
  await fs.writeFile(path, JSON.stringify({ servers, last: null, machine: 3 }));
  const store = createPlacesStore(path);
  expect(store.servers).toEqual([{ origin: HOME, projects: [], ...NO_MARK }]);
  expect(store.machine).toEqual(NO_MARK);
});

test("when a server was last there is kept, and one kept before that was written is read as it was", async () => {
  const store = createPlacesStore(path);
  const seen = "2026-12-29T14:31:00.000Z";
  store.keep({ origin: HOME, projects: [shop], seen });
  store.keep({ origin: LAB, projects: [] });
  expect(createPlacesStore(path).servers).toEqual([
    { origin: HOME, projects: [shop], seen, ...NO_MARK },
    { origin: LAB, projects: [], ...NO_MARK },
  ]);
  // What is no time takes nothing else with it.
  const text = await fs.readFile(path, "utf8");
  await fs.writeFile(path, text.replace(seen, "yesterday"));
  expect(createPlacesStore(path).servers[0]).toEqual({
    origin: HOME,
    projects: [shop],
    ...NO_MARK,
  });
});
