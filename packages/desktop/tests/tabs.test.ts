import { MAX_TABS } from "@opendesign/core";
import type { Discarded, HostDocument, QuitOutcome } from "@opendesign/server";
import { describe, expect, test } from "bun:test";
import { createTabs, type Left, type TabState } from "../src/tabs.ts";

const [A, B, C] = ["/a.opendesign", "/b.opendesign", "/c.opendesign"];

type FakePage = {
  path: string;
  place: string;
  /** It was made for a tab that does not show. */
  behind: boolean;
  /** What it would lose now. */
  lost: string | null;
  /** The last change it has alone. */
  last: string | null;
  held: boolean;
  messages: string[];
  /** Whether its tab showed as each came. */
  seen: boolean[];
  destroyed: boolean;
  says(state: Partial<TabState>): void;
};

/** A place whose server is a fake one: `documents` it has open, `refusals` what it answers instead. */
function fakePlace(name: string) {
  const documents = new Map<string, HostDocument>();
  const refusals = new Map<string, string>();
  const unsaved = new Map<string, { change: number | null; message: string }>();
  const quits: (readonly Discarded[])[] = [];
  const said: string[] = [];
  const server = {
    quit: { ok: true } as QuitOutcome,
    /** What it waits for before it answers. */
    gate: Promise.resolve(),
    /** The same, for one file. */
    slow: new Map<string, Promise<void>>(),
    untitled: 0,
    starts: 1,
  };
  async function open(path: string) {
    await server.gate;
    await server.slow.get(path);
    const message = refusals.get(path);
    if (message !== undefined) return { ok: false as const, message };
    // Two places name two documents the same.
    const document = documents.get(path) ?? { id: `${path}#${server.starts}`, path };
    documents.set(path, document);
    return { ok: true as const, document };
  }
  return {
    name,
    documents,
    refusals,
    unsaved,
    quits,
    said,
    server,
    open,
    create: () => open(`/Untitled ${++server.untitled}.opendesign`),
    async leave(id: string, discard: number | null): Promise<Left> {
      await server.gate;
      const document = [...documents.values()].find((one) => one.id === id);
      const failure = document === undefined ? undefined : unsaved.get(document.path);
      if (failure !== undefined && (failure.change === null || failure.change !== discard)) {
        return { ok: false, ...failure };
      }
      if (document !== undefined) documents.delete(document.path);
      return { ok: true };
    },
    async quit(discard: readonly Discarded[]) {
      quits.push(discard);
      await server.gate;
      return server.quit;
    },
    report: (message: string) => void said.push(message),
  };
}
type FakePlace = ReturnType<typeof fakePlace>;

/** Tabs of this machine, and of two places elsewhere. */
function harness() {
  const [local, shop, bank] = [fakePlace("local"), fakePlace("shop"), fakePlace("bank")];
  const reports: string[] = [];
  const shown: (string | null)[] = [];
  const counts = { changes: 0 };
  const pages: FakePage[] = [];
  /** The pages that load for a tab to come. */
  const loading = { now: 0, ever: 0 };
  const tabs = createTabs<FakePage, FakePlace>({
    closeWaitMs: 10,
    places: () => [local, shop, bank],
    prepare() {
      loading.now++;
      loading.ever++;
      return () => void loading.now--;
    },
    createPage({ place, path }, behind, onState) {
      const page: FakePage = {
        path,
        place: place.name,
        behind,
        lost: null,
        last: null,
        held: false,
        messages: [],
        seen: [],
        destroyed: false,
        says: (state) => onState({ path, unsaved: false, agents: [], ...state }),
      };
      pages.push(page);
      return {
        page,
        async settle() {
          page.held = true;
          return page.lost === null ? null : { message: page.lost, last: page.last };
        },
        release: () => void (page.held = false),
        report(message) {
          page.messages.push(message);
          page.seen.push(tabs.active?.page === page);
        },
        withdraw: (message) =>
          void (page.messages = page.messages.filter((other) => other !== message)),
        destroy: () => void (page.destroyed = true),
      };
    },
    onShow: (tab) => void shown.push(tab?.path ?? null),
    onChange: () => void counts.changes++,
    report: (message) => void reports.push(message),
  });
  return {
    ...local,
    tabs,
    /** What this machine's server is asked for, and says. */
    local: tabs.of(local),
    shop,
    bank,
    loading,
    reports,
    shown,
    /** How many times the bar was told to look again. */
    get changes() {
      return counts.changes;
    },
    pages,
    page: (path: string, place = "local") => {
      const page = pages.findLast((one) => one.path === path && one.place === place);
      if (page === undefined) throw new Error(`no page of ${path}`);
      return page;
    },
    idOf: (path: string, place = "local") =>
      tabs.list().find((tab) => tab.path === path && tab.place.name === place)?.id ?? -1,
    bar: () => tabs.list().map(({ path }) => path),
    /** The bar with whose each tab is. */
    sources: () => tabs.list().map(({ place, path }) => `${place.name} ${path}`),
    leaveLocal: () => tabs.leaveAll([local]),
    async opened(...paths: string[]) {
      for (const path of paths) {
        // oxlint-disable-next-line no-await-in-loop -- in this order
        expect(await tabs.of(local).open(path)).toBe(true);
      }
    },
  };
}

describe("opening", () => {
  test("each file opens in a tab of its own, last and shown; one already open is only shown", async () => {
    const h = harness();
    await h.opened(A, B);
    expect(h.bar()).toEqual([A, B]);
    expect(h.tabs.active?.path).toBe(B);
    await h.opened(A);
    expect(h.bar()).toEqual([A, B]);
    expect(h.shown).toEqual([A, B, A]);
    expect(h.pages).toHaveLength(2);
  });

  test("asked twice at once, one tab", async () => {
    const h = harness();
    expect(await Promise.all([h.local.open(A), h.local.open(A)])).toEqual([true, true]);
    expect(h.bar()).toEqual([A]);
  });

  test("its page loads while the server reads the file, and none is left when it does not open", async () => {
    const h = harness();
    const answer = Promise.withResolvers<void>();
    h.server.gate = answer.promise;
    h.refusals.set(B, "It is not a design.");
    const asked = [h.local.open(A), h.local.open(B)];
    expect(h.loading.now).toBe(2);
    answer.resolve();
    expect(await Promise.all(asked)).toEqual([true, false]);
    expect(h.loading).toEqual({ now: 0, ever: 2 });
    // It has its page.
    await h.opened(A);
    expect(h.loading.ever).toBe(2);
  });

  test("a file that does not open is told of, and what shows stays", async () => {
    const h = harness();
    h.refusals.set(B, "It is not a design.");
    expect(await h.local.open(B)).toBe(false);
    await h.opened(A);
    expect(await h.local.open(B)).toBe(false);
    expect(h.reports).toEqual(["It is not a design.", "It is not a design."]);
    expect(h.shown).toEqual([A]);
  });

  test("New shows the file made", async () => {
    const h = harness();
    expect(await h.local.create()).toBe(true);
    expect(await h.local.create()).toBe(true);
    expect(h.bar()).toEqual(["/Untitled 1.opendesign", "/Untitled 2.opendesign"]);
  });

  test("one opened while its tab closes is opened again once it did", async () => {
    const h = harness();
    await h.opened(A);
    const gate = Promise.withResolvers<void>();
    h.server.gate = gate.promise;
    const closing = h.tabs.close(h.idOf(A));
    const opening = h.local.open(A);
    gate.resolve();
    expect(await Promise.all([closing, opening])).toEqual([true, true]);
    expect(h.bar()).toEqual([A]);
    expect(h.pages.map(({ destroyed }) => destroyed)).toEqual([true, false]);
  });

  test(`at most ${MAX_TABS} tabs: one more is told of, an agent's too`, async () => {
    const h = harness();
    await h.opened(...Array.from({ length: MAX_TABS }, (_, i) => `/${i}.opendesign`));
    expect(await h.local.open(A)).toBe(false);
    expect(h.reports.at(-1)).toContain("close one first to open a.opendesign");
    await h.local.agentOpened({ id: "b", path: B });
    // Told on the pages of its place: another may show.
    expect(h.said.at(-1)).toContain("An agent opened b.opendesign");
    expect(h.tabs.list()).toHaveLength(MAX_TABS);
    await h.opened("/0.opendesign");
  });
});

describe("what the server does by itself", () => {
  test("a document an agent opens gets the last tab, and what shows stays", async () => {
    const h = harness();
    await h.opened(A);
    const { changes } = h;
    await h.local.agentOpened({ id: "b", path: B });
    expect(h.bar()).toEqual([A, B]);
    expect(h.pages.map(({ behind }) => behind)).toEqual([false, true]);
    // The bar is told of the new tab, though nothing else shows.
    expect(h.changes).toBe(changes + 1);
    await h.local.agentOpened({ id: "b", path: B });
    await h.local.agentOpened({ id: `${A}#1`, path: A });
    expect([h.tabs.active?.path, h.shown, h.reports]).toEqual([A, [A], []]);
    h.tabs.activate(null);
    await h.local.agentOpened({ id: "c", path: C });
    await h.local.agentOpened({ id: "b", path: B });
    expect(h.bar()).toEqual([A, B, C]);
    expect([h.tabs.active, h.shown]).toEqual([null, [A, null]]);
  });

  test("one an agent opened shows once the person opens it, or goes to it", async () => {
    const h = harness();
    h.documents.set(B, { id: "b", path: B });
    await h.local.agentOpened({ id: "b", path: B });
    await h.local.agentOpened({ id: "c", path: C });
    await h.opened(B);
    expect([h.bar(), h.shown]).toEqual([[B, C], [B]]);
    expect(h.tabs.activate(h.idOf(C))).toBe(true);
    expect(h.shown).toEqual([B, C]);
  });

  test("a person and an agent who open the same file at once get one tab, which shows", async () => {
    const h = harness();
    const gate = Promise.withResolvers<void>();
    h.server.gate = gate.promise;
    const opening = h.local.open(A);
    await h.local.agentOpened({ id: `${A}#1`, path: A });
    expect(h.tabs.active).toBeNull();
    gate.resolve();
    expect(await opening).toBe(true);
    expect([h.bar(), h.tabs.active?.path, h.loading.now]).toEqual([[A], A, 0]);
  });

  test("one it closes goes, and the person is told why", async () => {
    const h = harness();
    await h.opened(A);
    h.local.closed({ id: `${A}#1`, path: A }, "It was handed over.");
    expect([h.bar(), h.said, h.tabs.active]).toEqual([[], ["It was handed over."], null]);
    h.local.closed({ id: "unknown", path: B }, "Not ours.");
    expect(h.said).toHaveLength(1);
  });

  test("started again, it opens every tab's file, and what was told of the former is gone", async () => {
    const h = harness();
    await h.opened(A, B);
    h.unsaved.set(A, { change: 3, message: "disk full" });
    await h.tabs.close(h.idOf(A));
    expect(h.page(A).messages).toHaveLength(1);
    h.documents.clear();
    h.server.starts = 2;
    await h.local.reopen();
    expect(h.tabs.list().map(({ document }) => document)).toEqual([`${A}#2`, `${B}#2`]);
    expect(h.page(A).messages).toEqual([]);
    // Change 3 is not the change 3 of the server that went.
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
  });

  test("started again, each tab's new name is said as it has it, not once the slowest does", async () => {
    const h = harness();
    await h.opened(A, B);
    h.documents.clear();
    h.server.starts = 2;
    const slow = Promise.withResolvers<void>();
    const named: (string | undefined)[] = [];
    const first = Promise.withResolvers<void>();
    h.server.slow.set(A, slow.promise);
    const again = h.local.reopen(() => {
      named.push(h.tabs.active?.document);
      first.resolve();
    });
    await first.promise;
    expect(named).toEqual([`${B}#2`]);
    slow.resolve();
    await again;
    expect(named).toHaveLength(2);
  });
});

describe("closing", () => {
  test("the next tab shows, else the previous, else Home; one behind changes nothing", async () => {
    const h = harness();
    await h.opened(A, B, C);
    await h.tabs.close(h.idOf(A));
    expect(h.tabs.active?.path).toBe(C);
    await h.opened(A);
    h.tabs.move(h.idOf(A), 0);
    await h.tabs.close(h.idOf(A));
    expect(h.tabs.active?.path).toBe(B);
    h.tabs.activate(h.idOf(C));
    await h.tabs.close(h.idOf(C));
    expect(h.tabs.active?.path).toBe(B);
    await h.tabs.close(h.idOf(B));
    expect([h.tabs.active, h.documents.size]).toEqual([null, 0]);
  });

  test("changes no disk took keep the tab, shown and released; asked again, those alone go", async () => {
    const h = harness();
    await h.opened(A, B);
    h.unsaved.set(A, { change: 3, message: "disk full" });
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
    expect(h.tabs.active?.path).toBe(A);
    expect(h.page(A).held).toBe(false);
    expect(h.page(A).messages).toEqual([
      "Could not save a.opendesign: disk full\n" +
        "Your last changes are not on disk. Repeat the action to discard them.",
    ]);
    // A change since is not what they were told of.
    h.unsaved.set(A, { change: 4, message: "disk full" });
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
    expect(h.page(A).messages).toHaveLength(1);
    expect(await h.tabs.close(h.idOf(A))).toBe(true);
    expect(h.bar()).toEqual([B]);
  });

  test("what the page itself would lose is told first, then discarded", async () => {
    const h = harness();
    await h.opened(A);
    h.page(A).lost = "the server did not take a change of yours";
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
    expect(h.documents.size).toBe(1);
    expect(h.page(A).messages[0]).toContain("did not take a change");
    expect(await h.tabs.close(h.idOf(A))).toBe(true);
  });

  test("a save that went well since takes the warning away: nothing is discarded unseen", async () => {
    const h = harness();
    await h.opened(A);
    h.unsaved.set(A, { change: 3, message: "disk full" });
    await h.tabs.close(h.idOf(A));
    h.page(A).says({ unsaved: true });
    expect(h.page(A).messages).toHaveLength(1);
    h.page(A).says({ unsaved: false });
    expect(h.page(A).messages).toEqual([]);
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
  });

  test("a change since what the page would lose was told: the same text is told of again", async () => {
    const h = harness();
    await h.opened(A);
    const lost = "“wide” in the width field is no value";
    h.page(A).lost = lost;
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
    h.page(A).lost = null;
    h.page(A).says({ unsaved: true });
    h.page(A).says({ unsaved: false });
    expect(h.page(A).messages).toEqual([]);
    h.page(A).lost = lost;
    expect(await h.tabs.prepareToQuit()).toBe(false);
    expect(h.quits).toEqual([]);
    expect(await h.tabs.prepareToQuit()).toBe(true);
  });

  test("what a quit would lose is said once its tab shows: behind another, nobody reads it", async () => {
    const h = harness();
    await h.tabs.of(h.shop).open(A);
    await h.opened(B);
    h.page(A, "shop").lost = "the server does not let you in";
    expect(await h.tabs.prepareToQuit()).toBe(false);
    expect(h.tabs.active?.place).toBe(h.shop);
    expect(h.page(A, "shop").seen).toEqual([true]);
  });

  test("a change made since the warning is told of, not discarded: at a close and at a quit", async () => {
    const h = harness();
    await h.opened(A);
    Object.assign(h.page(A), { lost: "the server does not answer", last: "v 1" });
    expect(await h.tabs.prepareToQuit()).toBe(false);
    // The words are the same, and it was unsaved all along: only the change tells.
    h.page(A).last = "v 2";
    expect(await h.tabs.prepareToQuit()).toBe(false);
    h.page(A).last = "v 3";
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
    expect(h.quits).toEqual([]);
    expect(await h.tabs.prepareToQuit()).toBe(true);
  });

  test("a server that does not answer keeps the tab once, not for good", async () => {
    const h = harness();
    await h.opened(A);
    h.unsaved.set(A, { change: null, message: "it does not answer." });
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
    expect(await h.tabs.close(h.idOf(A))).toBe(true);
  });

  test("two closes at once never discard: the second was asked before the warning", async () => {
    const h = harness();
    await h.opened(A);
    h.unsaved.set(A, { change: 3, message: "disk full" });
    const id = h.idOf(A);
    expect(await Promise.all([h.tabs.close(id), h.tabs.close(id)])).toEqual([false, false]);
  });
});

describe("the bar", () => {
  test("the keys count Home as the first tab, and go around", async () => {
    const h = harness();
    await h.opened(A, B);
    expect(h.tabs.activateAt(1)).toBe(true);
    expect(h.tabs.active).toBeNull();
    expect(h.tabs.activateAt(3)).toBe(true);
    expect(h.tabs.active?.path).toBe(B);
    expect(h.tabs.activateAt(4)).toBe(false);
    h.tabs.step(1);
    expect(h.tabs.active).toBeNull();
    h.tabs.step(-1);
    expect(h.tabs.active?.path).toBe(B);
    expect(h.tabs.activate(99)).toBe(false);
  });

  test("a tab moves among the documents', and follows its file", async () => {
    const h = harness();
    await h.opened(A, B, C);
    h.tabs.move(h.idOf(C), 0);
    h.tabs.move(h.idOf(A), 99);
    expect(h.bar()).toEqual([C, B, A]);
    expect(h.tabs.active?.path).toBe(C);
    h.page(B).says({ path: "/moved.opendesign", unsaved: true, agents: ["claude"] });
    expect(h.tabs.list()[1]).toMatchObject({
      path: "/moved.opendesign",
      unsaved: true,
      agents: ["claude"],
    });
  });
});

describe("an action on a file", () => {
  test("waits for what is typed in its page, which goes on after", async () => {
    const h = harness();
    await h.opened(A);
    expect(await h.tabs.settled(h.idOf(A))).toBeNull();
    expect(h.page(A).held).toBe(false);
    h.page(A).lost = "a change of yours";
    expect(await h.tabs.settled(h.idOf(A))).toBe("a change of yours");
  });

  test("the server's own holds the page until it resumes, unless its tab closes", async () => {
    const h = harness();
    await h.opened(A);
    const document = h.documents.get(A)!;
    h.page(A).lost = "a change of yours";
    expect(await h.local.settle(document)).toBe("a change of yours");
    expect(h.page(A).held).toBe(true);
    h.local.resume(document);
    expect(h.page(A).held).toBe(false);
    h.page(A).lost = null;
    const gate = Promise.withResolvers<void>();
    h.server.gate = gate.promise;
    const closing = h.tabs.close(h.idOf(A));
    await h.local.settle(document);
    h.local.resume(document);
    expect(h.page(A).held).toBe(true);
    gate.resolve();
    expect(await closing).toBe(true);
    expect(await h.local.settle(document)).toBeNull();
  });

  test("the page the server holds stays held, whatever else is done with it meanwhile", async () => {
    const h = harness();
    await h.opened(A);
    const document = h.documents.get(A)!;
    await h.local.settle(document);
    // A bundle of it, a close and a quit that are refused.
    await h.tabs.settled(h.idOf(A));
    expect(h.page(A).held).toBe(true);
    h.unsaved.set(A, { change: 3, message: "disk full" });
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
    expect(h.page(A).held).toBe(true);
    h.server.quit = { ok: false, unsaved: [], message: "it does not answer." };
    expect(await h.tabs.prepareToQuit()).toBe(false);
    expect(h.page(A).held).toBe(true);
    h.local.resume(document);
    expect(h.page(A).held).toBe(false);
    // Said again, it lets go of nothing else.
    h.local.resume(document);
    const gate = Promise.withResolvers<void>();
    h.server.gate = gate.promise;
    const closing = h.tabs.close(h.idOf(A));
    await h.tabs.settled(h.idOf(A));
    expect(h.page(A).held).toBe(true);
    gate.resolve();
    await closing;
  });

  test("a server that went while it held a page holds it no more", async () => {
    const h = harness();
    await h.opened(A);
    await h.local.settle(h.documents.get(A)!);
    h.server.starts++;
    h.documents.clear();
    await h.local.reopen();
    expect(h.page(A).held).toBe(false);
  });
});

describe("quitting", () => {
  test("every page settles, those behind too, then the server ends and nothing opens", async () => {
    const h = harness();
    await h.opened(A, B);
    expect(await h.tabs.prepareToQuit()).toBe(true);
    expect(h.pages.map(({ held }) => held)).toEqual([true, true]);
    expect(h.quits).toEqual([[]]);
    expect(await h.local.open(C)).toBe(false);
    await h.local.agentOpened({ id: "c", path: C });
    expect(h.bar()).toEqual([A, B]);
    // Asked again: the window closes, then the app quits.
    expect(await h.tabs.prepareToQuit()).toBe(true);
    expect(h.quits).toHaveLength(1);
  });

  test("a change no disk took in a tab behind cancels it, names the file, shows its tab", async () => {
    const h = harness();
    await h.opened(A, B);
    const unsaved = [{ document: `${A}#1`, path: A, change: 3, message: "disk full" }];
    h.server.quit = { ok: false, unsaved };
    expect(await h.tabs.prepareToQuit()).toBe(false);
    expect(h.tabs.active?.path).toBe(A);
    expect(h.page(A).messages[0]).toContain("Could not save a.opendesign: disk full");
    expect(h.pages.map(({ held }) => held)).toEqual([false, false]);
    // Asked again, that change alone is discarded.
    h.server.quit = { ok: true };
    expect(await h.tabs.prepareToQuit()).toBe(true);
    expect(h.quits[1]).toContainEqual({ document: `${A}#1`, change: 3 });
  });

  test("what a page would lose keeps the server from being asked", async () => {
    const h = harness();
    await h.opened(A, B);
    h.page(A).lost = "2 changes of yours";
    expect(await h.tabs.prepareToQuit()).toBe(false);
    expect(h.quits).toEqual([]);
    h.page(B).lost = "a change of yours";
    expect(await h.tabs.prepareToQuit()).toBe(false);
    for (const page of h.pages) {
      expect(page.messages.join()).toContain("Could not save a.opendesign: 2 changes of yours");
      expect(page.messages.join()).toContain("Could not save b.opendesign: a change of yours");
    }
    expect(await h.tabs.prepareToQuit()).toBe(true);
  });

  test("a server that does not end is told of, once; asked again, the app goes all the same", async () => {
    const h = harness();
    h.server.quit = { ok: false, unsaved: [], message: "it does not answer." };
    expect(await h.tabs.prepareToQuit()).toBe(false);
    expect(h.reports[0]).toContain("did not end well: it does not answer.");
    expect(await h.tabs.prepareToQuit()).toBe(true);
  });

  test("a close the server is slow to answer goes on, held, and keeps no quit waiting", async () => {
    const h = harness();
    await h.opened(A);
    const gate = Promise.withResolvers<void>();
    h.server.gate = gate.promise;
    const closing = h.tabs.close(h.idOf(A));
    h.server.quit = { ok: false, unsaved: [], message: "it does not answer." };
    const quit = h.tabs.prepareToQuit();
    await Bun.sleep(50);
    expect(h.quits).toHaveLength(1);
    gate.resolve();
    expect(await quit).toBe(false);
    expect(await closing).toBe(true);
    expect(h.bar()).toEqual([]);

    await h.opened(B);
    const again = Promise.withResolvers<void>();
    h.server.gate = again.promise;
    const other = h.tabs.close(h.idOf(B));
    h.tabs.activate(null);
    // The quit is refused first: the page of the close still running is not given back.
    h.page(B).lost = "a change of yours";
    expect(await h.tabs.prepareToQuit()).toBe(false);
    expect(h.page(B).held).toBe(true);
    again.resolve();
    expect(await other).toBe(true);
    expect(h.bar()).toEqual([]);
  });

  test("two quits at once are one; a close running ends first", async () => {
    const h = harness();
    await h.opened(A);
    h.unsaved.set(A, { change: 3, message: "disk full" });
    const gate = Promise.withResolvers<void>();
    h.server.gate = gate.promise;
    const closing = h.tabs.close(h.idOf(A));
    h.server.quit = { ok: false, unsaved: [], message: "it does not answer." };
    const quits = [h.tabs.prepareToQuit(), h.tabs.prepareToQuit()];
    expect(h.quits).toEqual([]);
    gate.resolve();
    expect(await closing).toBe(false);
    expect(await Promise.all(quits)).toEqual([false, false]);
    expect(h.quits).toHaveLength(1);
  });
});

describe("leaving a place for good", () => {
  test("every page settles, the server is left, its tabs go, and only the others open files", async () => {
    const h = harness();
    await h.opened(A, B);
    expect(await h.leaveLocal()).toBe(true);
    expect(h.quits).toEqual([[]]);
    expect(h.pages.map(({ held, destroyed }) => [held, destroyed])).toEqual([
      [true, true],
      [true, true],
    ]);
    // Home at once: no tab shows on the way.
    expect(h.shown.slice(2)).toEqual([null]);
    expect(h.bar()).toEqual([]);
    expect([await h.local.open(C), h.local.inUse]).toEqual([false, false]);
    expect(await h.tabs.of(h.shop).open(C)).toBe(true);
    expect(h.sources()).toEqual(["shop /c.opendesign"]);
  });

  test("a change no disk took keeps the window there, its tabs as they were", async () => {
    const h = harness();
    await h.opened(A, B);
    h.server.quit = {
      ok: false,
      unsaved: [{ document: `${A}#1`, path: A, change: 3, message: "disk full" }],
    };
    expect(await h.leaveLocal()).toBe(false);
    expect(h.bar()).toEqual([A, B]);
    expect(h.tabs.active?.path).toBe(A);
    expect(h.page(A).messages[0]).toContain("Could not save a.opendesign: disk full");
    expect(h.pages.map(({ held, destroyed }) => [held, destroyed])).toEqual([
      [false, false],
      [false, false],
    ]);
    await h.opened(C);
  });

  test("what the server left was asked to open, or opened for an agent, gets no tab", async () => {
    const h = harness();
    const gate = Promise.withResolvers<void>();
    h.server.gate = gate.promise;
    const opening = h.local.open(A);
    const leaving = h.leaveLocal();
    // Asked meanwhile: the place is about to be another.
    expect(await h.local.open(B)).toBe(false);
    const opened = h.local.agentOpened({ id: "c", path: C });
    gate.resolve();
    expect(await leaving).toBe(true);
    expect(await opening).toBe(false);
    await opened;
    expect(h.bar()).toEqual([]);
  });

  test("a quit asked meanwhile comes after, and ends the next server too", async () => {
    const h = harness();
    await h.opened(A);
    const [left, quit] = await Promise.all([h.leaveLocal(), h.tabs.prepareToQuit()]);
    expect([left, quit]).toEqual([true, true]);
    expect(h.quits).toHaveLength(2);
    expect(await h.leaveLocal()).toBe(false);
  });

  test("discards only what its own warning named, not what a close was told", async () => {
    const h = harness();
    await h.opened(A);
    const failure = { change: 3, message: "disk full" };
    h.unsaved.set(A, failure);
    h.server.quit = { ok: false, unsaved: [{ document: `${A}#1`, path: A, ...failure }] };
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
    // The person goes elsewhere: they were told nothing of what that loses.
    expect(await h.leaveLocal()).toBe(false);
    expect(h.quits).toEqual([[]]);
    // Nor does that warning end the app.
    expect(await h.tabs.prepareToQuit()).toBe(false);
    expect(await h.leaveLocal()).toBe(false);
    expect(h.quits).toEqual([[], [], []]);
    expect(h.bar()).toEqual([A]);
    await h.leaveLocal();
    expect(h.quits.at(-1)).toContainEqual({ document: `${A}#1`, change: 3 });
  });

  test("what a page alone has is told again to who goes elsewhere", async () => {
    const h = harness();
    await h.opened(A);
    Object.assign(h.page(A), { lost: "It is refused.", last: "x" });
    expect(await h.tabs.close(h.idOf(A))).toBe(false);
    expect(await h.leaveLocal()).toBe(false);
    expect(h.bar()).toEqual([A]);
    expect(await h.leaveLocal()).toBe(true);
  });
});

// Each place has its server; what is asked of one, or said by one, is never another's (#108).
describe("tabs of several places", () => {
  test("two designs of one path and one ID are two tabs, each asked of its own server", async () => {
    const h = harness();
    await h.opened(A);
    const shop = h.tabs.of(h.shop);
    expect(await shop.open(A)).toBe(true);
    expect(await h.tabs.of(h.bank).open(A)).toBe(true);
    expect(h.sources()).toEqual([
      "local /a.opendesign",
      "shop /a.opendesign",
      "bank /a.opendesign",
    ]);
    expect(await shop.open(A)).toBe(true);
    expect([h.tabs.active?.place.name, h.tabs.list().length]).toEqual(["shop", 3]);
    expect(await h.tabs.close(h.idOf(A, "shop"))).toBe(true);
    expect(h.sources()).toEqual(["local /a.opendesign", "bank /a.opendesign"]);
    expect([h, h.shop, h.bank].map(({ documents }) => documents.size)).toEqual([1, 0, 1]);
  });

  test("what a server says of its document is of that one, though another names one the same", async () => {
    const h = harness();
    await h.opened(A);
    const [shop, bank] = [h.tabs.of(h.shop), h.tabs.of(h.bank)];
    await shop.open(A);
    const document = h.shop.documents.get(A)!;
    h.page(A).lost = "a change of this machine";
    expect(await shop.settle(document)).toBeNull();
    expect([h.page(A).held, h.page(A, "shop").held]).toEqual([false, true]);
    h.local.resume(document);
    expect(h.page(A, "shop").held).toBe(true);
    shop.resume(document);
    // None of its own has it.
    bank.closed(document, "Closed at the bank.");
    expect([h.sources(), h.bank.said]).toEqual([["local /a.opendesign", "shop /a.opendesign"], []]);
    shop.closed(document, "It was moved.");
    expect(h.sources()).toEqual(["local /a.opendesign"]);
    expect([h.shop.said, h.said, h.reports]).toEqual([["It was moved."], [], []]);
    await shop.agentOpened(document);
    expect(h.sources()).toEqual(["local /a.opendesign", "shop /a.opendesign"]);
  });

  test("a server started again opens its own designs, and those of the others stay as they are", async () => {
    const h = harness();
    await h.opened(A);
    await h.tabs.of(h.shop).open(A);
    for (const place of [h, h.shop]) {
      place.documents.clear();
      place.server.starts = 2;
    }
    await h.tabs.of(h.shop).reopen();
    expect(h.tabs.list().map(({ document }) => document)).toEqual([`${A}#1`, `${A}#2`]);
  });

  test("one who goes elsewhere while a server is slow stays there, its design behind", async () => {
    const h = harness();
    await h.opened(A);
    const gate = Promise.withResolvers<void>();
    h.shop.server.gate = gate.promise;
    h.shop.refusals.set(C, "It is no design.");
    const shop = h.tabs.of(h.shop);
    const opening = [shop.open(B), shop.open(C)];
    expect(shop.inUse).toBe(true);
    // The others are as quick as ever.
    await h.opened(B);
    h.tabs.activate(h.idOf(A));
    gate.resolve();
    expect(await Promise.all(opening)).toEqual([true, false]);
    expect(h.sources()).toEqual([
      "local /a.opendesign",
      "local /b.opendesign",
      "shop /b.opendesign",
    ]);
    expect([h.tabs.active?.path, h.tabs.active?.place.name]).toEqual([A, "local"]);
    // Told where it was asked, not over the design of another.
    expect([h.reports, h.shop.said]).toEqual([[], ["It is no design."]]);
  });

  test("of two designs asked for, the last one shows, whichever server answers first", async () => {
    const h = harness();
    const gate = Promise.withResolvers<void>();
    h.shop.server.gate = gate.promise;
    const slow = h.tabs.of(h.shop).open(A);
    await h.opened(B);
    gate.resolve();
    expect(await slow).toBe(true);
    expect(h.sources()).toEqual(["local /b.opendesign", "shop /a.opendesign"]);
    expect(h.shown).toEqual([B]);
  });

  test("leaving one server closes its tabs alone, and one of them unsaved keeps them all", async () => {
    const h = harness();
    await h.opened(A);
    await h.tabs.of(h.shop).open(A);
    await h.tabs.of(h.bank).open(B);
    const both = () => h.tabs.leaveAll([h.shop, h.bank]);
    h.page(B, "bank").lost = "a change of yours";
    h.tabs.activate(h.idOf(A));
    expect(await both()).toBe(false);
    expect(h.tabs.list()).toHaveLength(3);
    // The one it is about shows.
    expect(h.tabs.active?.place.name).toBe("bank");
    expect(h.page(A).held).toBe(false);
    expect([h.page(A).messages, h.page(A, "shop").messages]).toEqual([[], []]);
    expect([h.shop.quits, h.bank.quits]).toEqual([[], []]);
    expect(await both()).toBe(true);
    expect([h.sources(), h.quits]).toEqual([["local /a.opendesign"], []]);
    expect([h.shop.quits, h.bank.quits]).toEqual([[[]], [[]]]);
    expect(h.page(A).destroyed).toBe(false);
  });

  test("a quit with work unsaved in two places names both, and tells each server its own", async () => {
    const h = harness();
    await h.opened(A);
    await h.tabs.of(h.shop).open(B);
    h.page(B, "shop").lost = "a change of yours";
    h.server.quit = {
      ok: false,
      unsaved: [{ document: `${A}#1`, path: A, change: 3, message: "disk full" }],
    };
    expect(await h.tabs.prepareToQuit()).toBe(false);
    expect(h.page(B, "shop").messages.join()).toContain("Could not save b.opendesign");
    // No server is left before every page let go of what it has.
    expect([h.quits, h.shop.quits]).toEqual([[], []]);
    expect(await h.tabs.prepareToQuit()).toBe(false);
    expect(h.page(A).messages.join()).toContain("Could not save a.opendesign: disk full");
    // This machine's own may refuse: the others are not left yet.
    expect(h.shop.quits).toEqual([]);
    h.server.quit = { ok: true };
    expect(await h.tabs.prepareToQuit()).toBe(true);
    expect(h.quits.at(-1)).toContainEqual({ document: `${A}#1`, change: 3 });
    expect(h.shop.quits).toEqual([[]]);
  });

  test("a close that waits for one server keeps no other tab from closing", async () => {
    const h = harness();
    await h.opened(A);
    await h.tabs.of(h.shop).open(A);
    const gate = Promise.withResolvers<void>();
    h.shop.server.gate = gate.promise;
    const slow = h.tabs.close(h.idOf(A, "shop"));
    expect(await h.tabs.close(h.idOf(A))).toBe(true);
    expect(h.sources()).toEqual(["shop /a.opendesign"]);
    gate.resolve();
    expect(await slow).toBe(true);
  });
});
