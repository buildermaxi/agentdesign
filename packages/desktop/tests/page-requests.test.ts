import type { MainMessage, ProjectsReport, RendererMessage } from "@opendesign/core";
import type { HostClient } from "@opendesign/server";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createPageRequests } from "../src/page-requests.ts";
import type { Reached } from "../src/server-link.ts";

const FILES: ProjectsReport = {
  folder: "/d",
  home: "/home/me",
  projects: [
    {
      path: "/d/a.opendesign",
      name: "a",
      modified: "2026-01-01T00:00:00.000Z",
      opened: null,
      pages: 1,
      missing: false,
      empty: false,
      thumbnail: null,
    },
  ],
};

/** A server whose actions answer `answers`, and `null` for the others: it has not got them. */
function harness(
  answers: Record<string, unknown> = {},
  reaches = true,
  joined = false,
  remote = false,
) {
  const home: MainMessage[] = [];
  const page: MainMessage[] = [];
  const reports: string[] = [];
  const asked: [string, unknown][] = [];
  const revealed: string[] = [];
  const opened: string[] = [];
  const server = { files: FILES as unknown, picked: null as string | null };
  const client = {
    async act(action: string, input: unknown) {
      asked.push([action, input]);
      const answer = answers[action] ?? null;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    list: async (list: string) => (list === "files" ? server.files : null),
    async addImage(bytes: Uint8Array) {
      if (!remote) throw new Error("cut");
      asked.push(["image", bytes.byteLength]);
      return { ok: true, src: "asset://1", width: 1, height: 1 };
    },
  } as unknown as HostClient;
  const reached = reaches ? ({ client, owned: !joined } as Reached) : null;
  const link = {
    // One that was joined is waited for once it went.
    reach: async () => (reaches || !joined ? reached : new Promise<null>(() => undefined)),
    now: reached,
    joined,
    remote,
  };
  const requests = createPageRequests({
    link,
    project: remote ? "5a0b" : null,
    isLeft: () => false,
    pickImageFile: async () => server.picked,
    chooseFolder: async () => server.picked,
    reveal: (path) => void revealed.push(path),
    openPath: (path) => void opened.push(path),
    home: (message) => void home.push(message),
    onListed: () => undefined,
    report: (message) => void reports.push(message),
  });
  return {
    requests,
    server,
    home,
    page,
    reports,
    asked,
    revealed,
    opened,
    async ask(message: RendererMessage) {
      const taken = requests.receive(message, (answer) => void page.push(answer));
      await Bun.sleep(1);
      return taken;
    },
  };
}

const failed = (message: string) => ({ ok: false, reason: "failed", message });
const said = (messages: MainMessage[]) =>
  messages.map((message) => (message.type === "projects" ? message.message : message.type));

describe("Home", () => {
  test("is given its list with what came of each action", async () => {
    const h = harness({ trash: { message: "Moved." }, folder: { ok: true } });
    await h.ask({ type: "projects-read" });
    expect(h.home).toEqual([{ type: "projects", report: FILES, message: null }]);
    await h.ask({ type: "projects-trash", paths: ["/d/a.opendesign"] });
    h.server.picked = "/e";
    await h.ask({ type: "projects-folder" });
    expect(said(h.home)).toEqual([null, "Moved.", null]);
    expect(h.asked).toEqual([
      ["trash", { paths: ["/d/a.opendesign"] }],
      ["folder", { path: "/e" }],
    ]);
  });

  test("shows only a file of its list, and opens only a design or a bundle", async () => {
    const h = harness();
    await h.ask({ type: "projects-reveal", path: "/d/a.opendesign" });
    expect(h.revealed).toEqual([]);
    await h.ask({ type: "projects-read" });
    await h.ask({ type: "projects-reveal", path: "/d/a.opendesign" });
    await h.ask({ type: "projects-reveal", path: "/etc/passwd" });
    expect(h.revealed).toEqual(["/d/a.opendesign"]);
    for (const path of ["/d/a.opendesign", "/d/a.opendesign.zip", "/d/a.txt", "a.opendesign"]) {
      // oxlint-disable-next-line no-await-in-loop -- in this order
      await h.ask({ type: "projects-open", path });
    }
    expect(h.opened).toEqual(["/d/a.opendesign", "/d/a.opendesign.zip"]);
    expect(said(h.home).at(-1)).toBe("a.opendesign is not an agentdesign file or bundle.");
  });

  test("opens a design renamed just before by its new name, once it has it", async () => {
    const renamed = { message: "Renamed.", path: "/d/b.opendesign" };
    const document = { id: "d", path: renamed.path };
    const h = harness({ "rename-file": renamed, open: { ok: true, document } });
    const list = Promise.withResolvers<unknown>();
    h.server.files = list.promise;
    // The list Home waits for is slow, and it still shows the former name.
    h.requests.listHome();
    void h.ask({ type: "projects-rename", path: "/d/a.opendesign", name: "b" });
    void h.ask({ type: "projects-open", path: "/d/a.opendesign" });
    expect(h.opened).toEqual(["/d/a.opendesign"]);
    const opening = h.requests.act("open", { path: h.opened[0]! });
    // Any other file waits for nothing.
    await h.requests.act("open", { path: "/d/c.opendesign" });
    expect(h.asked).toEqual([["open", { path: "/d/c.opendesign" }]]);
    list.resolve(FILES);
    expect(await opening).toEqual({ ok: true, document });
    expect(h.asked.slice(1)).toEqual([
      ["rename-file", { path: "/d/a.opendesign", name: "b" }],
      ["open", { path: "/d/b.opendesign" }],
    ]);
  });

  test("opens a design whose rename was refused by the name it kept", async () => {
    const h = harness({ "rename-file": { message: "Could not rename." }, open: { ok: true } });
    void h.ask({ type: "projects-rename", path: "/d/a.opendesign", name: "b" });
    await h.requests.act("open", { path: "/d/a.opendesign" });
    expect(h.asked.map(([action]) => action)).toEqual(["rename-file", "open"]);
    expect(h.asked[1]).toEqual(["open", { path: "/d/a.opendesign" }]);
  });

  test("opens a design at once, while its list is still read", () => {
    const h = harness();
    h.requests.listHome();
    void h.ask({ type: "projects-open", path: "/d/a.opendesign" });
    // What the person looks at next is after it, however slow the list.
    expect(h.opened).toEqual(["/d/a.opendesign"]);
  });

  test("a list that makes no sense keeps the last; with none, the person is told", async () => {
    const h = harness();
    h.server.files = { projects: "all" };
    h.requests.listHome();
    await Bun.sleep(1);
    expect([h.home, h.reports]).toEqual([[], ["agentdesign's server does not answer."]]);
    h.server.files = FILES;
    await h.ask({ type: "projects-read" });
    h.server.files = null;
    await h.ask({ type: "projects-read" });
    expect(h.home).toHaveLength(2);
  });
});

describe("a server without it, or that fails", () => {
  test("an action it has not is refused in words that say what to do", async () => {
    const h = harness();
    await h.ask({ type: "projects-duplicate", path: "/d/a.opendesign" });
    expect(said(h.home)).toEqual([
      "The server this window joined does not copy files: do it in a window with a server of its " +
        "own.",
    ]);
  });

  test("its own words are given, or that it does not answer", async () => {
    const h = harness({ "add-image": new Error("The image is too large.") });
    h.server.picked = "/d/photo.png";
    await h.ask({ type: "choose-image", id: 1 });
    await h.ask({ type: "add-image", id: 2, bytes: new Uint8Array([1]) });
    const none = harness({}, false);
    none.server.picked = "/d/photo.png";
    await none.ask({ type: "choose-image", id: 3 });
    expect([...h.page, ...none.page]).toEqual([
      { type: "image-chosen", id: 1, result: failed("The image is too large.") },
      { type: "image-chosen", id: 2, result: failed("agentdesign's server does not answer.") },
      { type: "image-chosen", id: 3, result: failed("agentdesign's server does not answer.") },
    ] as never);
  });

  test("every request of a page is answered", async () => {
    const h = harness();
    await h.ask({ type: "choose-image", id: 1 });
    await h.ask({ type: "resolve-images", id: 2, sources: ["https://a.example/b.png"] });
    await h.ask({ type: "font-families-read" });
    await h.ask({ type: "font-add", id: 3, family: "Karla" });
    expect(h.page).toMatchObject([
      { type: "image-chosen", id: 1, result: { ok: false, reason: "canceled" } },
      { type: "images-resolved", id: 2, results: [{ ok: false }] },
      { type: "font-families", families: { installed: [], google: [] } },
      { type: "font-added", id: 3, result: { ok: false } },
    ]);
    await h.ask({ type: "library-read" });
    expect(h.reports).toEqual(["The image library could not be read."]);
    await h.ask({ type: "library-empty", hashes: [] });
    expect(h.reports.at(-1)).toContain("The image library failed: The server this window joined");
  });

  test("a document is left at once on a server that was joined, there or not", async () => {
    for (const reaches of [true, false]) {
      const h = harness({}, reaches, true);
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect(await h.requests.leave("d", null)).toEqual({ ok: true });
    }
  });

  test("a document is left as the window's own server says, or not when there is none", async () => {
    const unsaved = { ok: false, reason: "unsaved", message: "disk full", change: 3 };
    const h = harness({ leave: unsaved });
    expect(await h.requests.leave("d", null)).toEqual({
      ok: false,
      message: "disk full",
      change: 3,
    });
    expect(h.asked).toEqual([["leave", { document: "d", discard: null }]]);
    expect(await harness({}, false).requests.leave("d", null)).toEqual({
      ok: false,
      message: "agentdesign's server does not answer.",
      change: null,
    });
  });

  test("a message that is none of these is left to the others", async () => {
    const h = harness();
    expect(await h.ask({ type: "ready" })).toBe(false);
  });
});

describe("a server elsewhere", () => {
  const PATH = "opendesign://5a0b/d1/card.opendesign";

  test("opens its own designs, and is never told of a file of this machine", async () => {
    const h = harness({ open: { ok: true } }, true, true, true);
    await h.ask({ type: "projects-open", path: PATH });
    expect(h.opened).toEqual([PATH]);
    expect(await h.requests.act("open", { path: PATH })).toEqual({ ok: true } as never);
    expect(await h.requests.act("open", { path: "/home/me/card.opendesign" })).toEqual({
      ok: false,
      reason: "failed",
      message: "These designs are on a server of another machine: it opens no file but its own.",
    });
    const bundle = "/home/me/card.opendesign.zip";
    expect(await h.requests.act("extract", { bundle, to: null })).toMatchObject({
      ok: false,
      message: expect.stringContaining("it opens no file but its own"),
    });
    for (const [action, input] of [
      ["copy", { document: "d1", to: "/home/me/copy.opendesign", replace: false }],
      ["export", { document: "d1", to: bundle }],
      ["trash", { paths: ["/home/me/card.opendesign"] }],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect(await h.requests.act(action, input as never)).toMatchObject({ ok: false });
    }
    expect(h.asked).toEqual([["open", { path: PATH }]]);
  });

  test("is asked for no design of another project, nor this machine for one of a server", async () => {
    const h = harness({ open: { ok: true } }, true, true, true);
    for (const path of ["opendesign://7c1d/d1/card.opendesign", "opendesign://5a0b7/d1/card"]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      expect(await h.requests.act("open", { path })).toMatchObject({ ok: false });
    }
    const local = harness({ open: { ok: true } });
    expect(await local.requests.act("open", { path: PATH })).toMatchObject({
      ok: false,
      message: expect.stringContaining("open it from Home"),
    });
    expect([h.asked, local.asked]).toEqual([[], []]);
  });

  test("is sent a picked image, not its path, and one that is text in an address", async () => {
    const h = harness({}, true, true, true);
    h.server.picked = join(import.meta.dir, "../../core/tests/fixtures/images/photo.png");
    const { size } = Bun.file(h.server.picked);
    await h.ask({ type: "choose-image", id: 1 });
    await until(() => h.page.length === 1);
    const sources = ["data:image/png;base64,AAAA", "https://a.example/b.png", "file:///etc/passwd"];
    await h.ask({ type: "resolve-images", id: 2, sources });
    await until(() => h.page.length === 2);
    expect(h.asked).toEqual([
      ["image", size],
      ["image", 3],
    ]);
    const no = {
      ok: false,
      message: "The server of these designs does not download images for this app.",
    };
    expect(h.page).toEqual([
      { type: "image-chosen", id: 1, result: { ok: true, src: "asset://1", width: 1, height: 1 } },
      { type: "images-resolved", id: 2, results: [{ ok: true, src: "asset://1" }, no, no] },
    ] as never);
  });
});

async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) {
    // oxlint-disable-next-line no-await-in-loop -- looks again a moment later
    await Bun.sleep(5);
  }
}

/** Two places, each with its requests: `leave` leaves the first for good. */
function places(first: Partial<HostClient>, reaches: Promise<unknown> | null = null) {
  const asked: string[] = [];
  const home: MainMessage[] = [];
  const page: MainMessage[] = [];
  const reports: string[] = [];
  let left = false;
  const make = (name: string, own: object, reach: Promise<unknown> | null) => {
    const client = {
      act: async (action: string) => void asked.push(`${name} ${action}`),
      async list(list: string) {
        asked.push(`${name} ${list}`);
        return list === "files" ? { ...FILES, folder: name } : null;
      },
      async addImage() {
        asked.push(`${name} image`);
        return { ok: true, src: `asset://${name}`, width: 1, height: 1 };
      },
      ...own,
    };
    const reached = { client, owned: false } as unknown as Reached;
    const requests = createPageRequests({
      link: {
        reach: () => (reach ?? Promise.resolve(reached)) as Promise<Reached | null>,
        now: reached,
        joined: true,
        remote: true,
      },
      project: "5a0b",
      isLeft: () => name === "one" && left,
      pickImageFile: async () => null,
      chooseFolder: async () => null,
      reveal: () => undefined,
      openPath: () => undefined,
      home: (message) => void home.push(message),
      onListed: () => undefined,
      report: (message) => void reports.push(message),
    });
    const ask = (message: RendererMessage) =>
      requests.receive(message, (answer) => void page.push(answer));
    return { requests, ask };
  };
  return {
    one: make("one", first, reaches),
    two: make("two", {}, null),
    asked,
    home,
    page,
    reports,
    leave: () => void (left = true),
  };
}

describe("a place that was left", () => {
  test("sends the images left of a paste to no server", async () => {
    const first = Promise.withResolvers<unknown>();
    const h = places({ addImage: () => first.promise as never });
    const source = `data:image/png;base64,${btoa("png")}`;
    h.one.ask({ type: "resolve-images", id: 1, sources: [source, source] });
    await Bun.sleep(5);
    h.leave();
    first.resolve({ ok: true, src: "asset://1", width: 1, height: 1 });
    await Bun.sleep(5);
    expect(h.asked).toEqual([]);
    expect(h.page).toEqual([
      {
        type: "images-resolved",
        id: 1,
        results: [
          { ok: true, src: "asset://1" },
          { ok: false, message: "Its place was left." },
        ],
      },
    ]);
  });

  test("keeps no other from showing its Home and Library", async () => {
    const h = places({}, new Promise(() => undefined));
    h.one.requests.listHome();
    h.one.ask({ type: "projects-trash", paths: ["/d/a.opendesign"] });
    h.one.ask({ type: "library-read" });
    await Bun.sleep(1);
    h.leave();
    h.two.requests.listHome();
    h.two.ask({ type: "library-read" });
    await Bun.sleep(5);
    expect(h.home).toMatchObject([{ type: "projects", report: { folder: "two" } }]);
    // What was asked of the former goes to no other.
    expect(h.asked).toEqual(["two files", "two library"]);
  });

  test("is told of no failure, nor of what was waiting for its server", async () => {
    const former = Promise.withResolvers<unknown>();
    const h = places({}, former.promise);
    h.one.requests.listHome();
    h.one.ask({ type: "projects-trash", paths: ["/d/a.opendesign"] });
    h.one.ask({ type: "library-read" });
    await Bun.sleep(1);
    h.leave();
    former.resolve(null);
    await Bun.sleep(5);
    expect([h.asked, h.home, h.reports]).toEqual([[], [], []]);
  });

  test("has no font and no agent any more", async () => {
    const former = Promise.withResolvers<unknown>();
    const list = async (name: string) => {
      await former.promise;
      return name === "fonts" ? [] : { agents: [], calls: [] };
    };
    const h = places({ list } as Partial<HostClient>);
    const answers = [h.one.requests.fonts(), h.one.requests.agents()];
    await Bun.sleep(1);
    h.leave();
    former.resolve(null);
    expect(await Promise.all(answers)).toEqual([null, null]);
  });
});
