// The renderer in a browser (#266), on a host and a clock of the test's. The real server and a real
// browser are in `packages/server/tests/smoke/browser.ts`.

import {
  applyPatches,
  createDocument,
  type Document,
  MAX_TABS,
  type ProjectsReport,
  readCopiedLayers,
  serializeDocument,
  type SharedClientOptions,
  type SyncClient,
  type SyncDraft,
  type SyncEditor,
  type SyncFocus,
  type SyncState,
  type SyncStatus,
} from "@opendesign/core";
import { describe, expect, test } from "bun:test";
import type { Measure } from "../src/boxes.ts";
import {
  type BrowserViewOptions,
  EXPLAIN_AFTER_MS,
  FILES_EVERY_MS,
  startBrowserView,
} from "../src/browser.ts";
import { BRIEF_OUTAGE_MS, QUIET_LINK_MS } from "../src/following.ts";
import { createEditor } from "../src/editor.ts";
import { THUMBNAIL_AGAIN_MS } from "../src/home.tsx";
import { editor, manualTimers, page, settle } from "./helpers.ts";

const HASH = "ab".repeat(32);
const ORIGIN = "http://127.0.0.1:7431";
const path = (name: string) => `/designs/${name}.opendesign`;

type Host = ReturnType<typeof editor> & { board: string; text: string };

/** A design of the host: an artboard of 100 by 100 holding a text and an image. */
function design(text: string): Host {
  const made = editor(createDocument());
  const pageId = made.execute("createPage", { name: "Page" }).output.pageId!;
  const board = made.execute("createArtboard", { pageId, name: "Board", width: 100, height: 100 })
    .output.nodeId!;
  const node = (type: string, tag: string, more: object) =>
    made.execute("createNode", { parent: board, type, tag, ...more }).output.nodeId!;
  const id = node("Text", "p", { text });
  node("Image", "img", { src: `asset://${HASH}` });
  made.execute("setStyles", {
    nodeIds: [board],
    declarations: [{ property: "background-image", value: `url("asset://${HASH}")` }],
  });
  return { ...made, board, text: id };
}

/** The artboard at the origin, its text in it: happy-dom lays nothing out. */
const measure: Measure = (_layer, elements) =>
  new Map(
    [...elements].flatMap(([id, element]) => {
      const box = { div: [0, 0, 100, 100], p: [10, 10, 50, 20], section: [60, 60, 40, 40] }[
        element.localName
      ];
      if (box === undefined) return [];
      const [x, y, width, height] = box as [number, number, number, number];
      return [[id, { x, y, width, height }] as const];
    }),
  );

/** One link of the page to a document of the host, moved by the test. */
type Link = {
  path: string;
  client: SyncClient;
  focused: SyncFocus;
  selected: readonly string[];
  closed: boolean;
  /** The host's document comes whole, as after a first connection or a restart. */
  read(): void;
  become(status: SyncStatus): void;
  /** The host says who edits the document. */
  edits(who: SyncEditor): void;
  /** It says what is beside the text. */
  tells(state: Partial<SyncState>): void;
  /** What the page asked for, in order. */
  asks: string[];
  /** The same of its link: to make it again, or to leave it. */
  links: string[];
};

const refuse = () => {
  throw new Error("The page asked for a write.");
};
/** An answer that does not come. */
const silence = () => new Promise<never>(() => undefined);

function visit(
  options: {
    hash?: string;
    tabs?: string[];
    make?: () => FontFace;
    writes?: boolean;
    isMac?: boolean;
    given?: Pick<BrowserViewOptions, "addImage" | "readImage" | "writeClipboard">;
  } = {},
) {
  const { window, container } = page();
  window.happyDOM.setURL(`${ORIGIN}/${options.hash ?? ""}`);
  if (options.tabs !== undefined) {
    window.sessionStorage.setItem("opendesign.tabs", JSON.stringify(options.tabs));
  }
  const clock = manualTimers();
  const designs: Record<string, Host> = { card: design("Hello"), other: design("Other") };
  const links: Link[] = [];
  let generation = 0;
  const features =
    options.writes === true ? (["write", "presence"] as const) : (["presence"] as const);
  const connect = (asked: SharedClientOptions): SyncClient => {
    const at = "path" in asked.document ? asked.document.path : "";
    let status: SyncStatus = { state: "connecting" };
    let document: Document | null = null;
    let scope: SyncClient["scope"] = null;
    let editing: SyncEditor = "nobody";
    let drafts: SyncDraft[] = [];
    let state: SyncState | null = null;
    let last = 0;
    const asks: string[] = [];
    const ask = options.writes === true ? (what: string) => void asks.push(what) : refuse;
    const link: Link = {
      path: at,
      asks,
      links: [],
      edits(who) {
        editing = who;
        asked.onEditor?.(who);
      },
      tells(told) {
        state = {
          path: at,
          canUndo: false,
          canRedo: false,
          unsaved: false,
          saveError: null,
          working: [],
          claims: [],
          comments: [],
          ...told,
        };
        asked.onState?.(state);
      },
      focused: asked.focused ?? true,
      selected: [],
      closed: false,
      read() {
        const host = designs[at.replaceAll(/^\/designs\/|\.opendesign$/g, "")];
        if (host === undefined) throw new Error(`No design at ${at}.`);
        scope = {
          environment: "e",
          document: "d",
          generation: ++generation,
          view: `v${generation}`,
        };
        document = structuredClone(host.doc);
        asked.onReset?.(document);
        link.become({ state: "live" });
      },
      become(next) {
        status = next;
        asked.onStatus?.(next);
      },
      client: {
        get status() {
          return status;
        },
        get document() {
          return document;
        },
        get scope() {
          return scope;
        },
        get revision() {
          return revision;
        },
        get current() {
          return status.state === "live";
        },
        features,
        pending: 0,
        get drafts() {
          return drafts;
        },
        get editor() {
          return editing;
        },
        execute: refuse,
        begin: () => ++last,
        edit(_n, { commands }) {
          ask(commands.map(({ name }) => name).join());
          return silence();
        },
        get state() {
          return state;
        },
        undoComment(id) {
          ask(`undo-comment ${id}`);
          return silence();
        },
        undo() {
          ask("undo");
          return silence();
        },
        redo() {
          ask("redo");
          return silence();
        },
        reserve: () => undefined,
        release: () => undefined,
        takeOver: () => ask("take-over"),
        setAside(n, operation, refusal) {
          drafts = [...drafts, { n, operation, refusal }];
          asked.onDraft?.(drafts.at(-1)!);
        },
        discard: (n) => void (drafts = drafts.filter((draft) => draft.n !== n)),
        select: (ids) => (link.selected = ids),
        focus: (focused) => (link.focused = focused),
        retry: () => void link.links.push("retry"),
        pause: () => void link.links.push("pause"),
        close() {
          link.closed = true;
          link.become({ state: "closed" });
        },
      },
    };
    expect(asked.features).toEqual(["write", "presence", "state", "visibility"]);
    links.push(link);
    changes.set(link, (patches) => {
      if (document === null) return;
      applyAll(document, patches);
      const author = { kind: "agent", id: "claude" } as const;
      asked.onChange?.({ revision, patches, author, n: null });
    });
    return link.client;
  };
  /** The last change of the host. */
  let revision = 0;
  const changes = new Map<Link, (patches: never[]) => void>();
  /** What the server answers, by path; none for one that does not answer. */
  const answers: Record<string, unknown> = {
    "/sync/files": report(["card", "other"]),
    "/sync/fonts": [],
    missing: [],
  };
  const asked: string[] = [];
  const get = async (target: string) => {
    asked.push(target);
    const value = await answers[target.includes("/missing-images") ? "missing" : target];
    return { status: value === undefined ? 503 : 200, text: JSON.stringify(value) };
  };
  const view = startBrowserView({
    base: ORIGIN,
    container,
    connect,
    get,
    timers: clock.timers,
    editor: { isMac: options.isMac ?? false, timers: clock.timers, measure },
    fonts: { set: { add: () => undefined }, make: options.make ?? (() => ({}) as FontFace) },
    installed: (family) => family === "Arial",
    ...options.given,
  });
  const query = <T extends Element = HTMLElement>(selector: string) =>
    container.querySelector(selector) as T | null;
  const shownIn = (selector: string) => {
    const element = query(selector);
    return element === null || element.hidden ? null : element.textContent;
  };
  return {
    view,
    window,
    container,
    clock,
    designs,
    links,
    answers,
    asked,
    query,
    link: (name: string) => links.findLast((link) => link.path === path(name))!,
    /** An agent runs a command on the host: every link that holds the document gets the patches. */
    agent(name: string, command: string, input: unknown) {
      revision++;
      const { patches } = designs[name]!.execute(command, input);
      for (const link of links) {
        if (link.path === path(name) && !link.closed) changes.get(link)?.(patches as never[]);
      }
    },
    status: () => shownIn(".od-status"),
    notice: () => shownIn(".od-notice"),
    connection: () => query(".od-connection-text")?.textContent ?? null,
    said: () => query('.od-connection-area [role="status"]')?.textContent,
    tabs: () => [...container.querySelectorAll(".od-tab-label")].map((label) => label.textContent),
    active: () => query('.od-tab[data-active="true"]')?.textContent,
    texts: () =>
      [...container.querySelectorAll(".od-canvas p[data-od-id]")].map((text) => text.textContent),
    async click(selector: string) {
      query(selector)!.click();
      await settle();
    },
    /** Presses a key, and tells whether the browser has it: the page did not take it. */
    key(
      key: string,
      init: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean } = {},
    ): boolean {
      return window.dispatchEvent(
        new window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }),
      );
    },
  };
}

function applyAll(document: Document, patches: never[]): void {
  const applied = applyPatches(document, patches);
  if (!applied.ok) throw new Error("The patches do not apply.");
}

function report(names: string[], thumbnail: string | null = null): ProjectsReport {
  return {
    folder: "/designs",
    home: "/home/me",
    projects: names.map((name) => ({
      path: path(name),
      name,
      modified: "2026-12-14T12:00:00.000Z",
      opened: null,
      pages: 1,
      missing: false,
      empty: false,
      thumbnail,
    })),
  };
}

const tabOf = (name: string) => `[data-tab][title="${path(name)}"] .od-tab-name`;
const HOME_TAB = ".od-tab-home";

describe("the tabs of a page", () => {
  test("opening a design by address saves all the tabs for a reload", async () => {
    const v = visit({ hash: `#${encodeURIComponent(path("card"))}` });
    v.window.location.hash = `#${encodeURIComponent(path("other"))}`;
    v.window.dispatchEvent(new v.window.Event("hashchange"));
    await settle();
    expect(JSON.parse(v.window.sessionStorage.getItem("opendesign.tabs")!)).toEqual([
      path("card"),
      path("other"),
    ]);
  });

  test("a full tab strip refuses a new address and keeps the current design", async () => {
    const tabs = [path("card"), ...Array.from({ length: MAX_TABS - 1 }, (_, i) => path(String(i)))];
    const hash = `#${encodeURIComponent(path("card"))}`;
    const v = visit({ hash, tabs });
    v.link("card").read();
    await settle();
    v.window.location.hash = `#${encodeURIComponent(path("other"))}`;
    v.window.dispatchEvent(new v.window.Event("hashchange"));
    await settle();
    expect(v.links).toHaveLength(MAX_TABS);
    expect(v.window.location.hash).toBe(hash);
    expect(v.window.document.title).toBe("card — agentdesign");
    expect(v.tabs()).toHaveLength(MAX_TABS);
    expect(v.texts()).toEqual(["Hello"]);
    expect(v.status()).toContain("Close a tab");
  });

  test("a design opens from Home, and its address, title and link are this page's", async () => {
    const v = visit();
    await settle();
    expect(v.active()).toBe("Home");
    expect([...v.container.querySelectorAll(".od-home-name")].map((n) => n.textContent)).toEqual([
      "card",
      "other",
    ]);
    // Nothing that acts on files.
    expect(v.container.textContent).not.toMatch(/New file|Open…|Change/);
    v.query(".od-home-card")!.dispatchEvent(
      new v.window.MouseEvent("dblclick", { bubbles: true }) as unknown as Event,
    );
    v.link("card").read();
    await settle();
    expect(v.texts()).toEqual(["Hello"]);
    expect(v.window.location.hash).toBe(`#${encodeURIComponent(path("card"))}`);
    expect(v.window.document.title).toBe("card — agentdesign");
    expect(v.link("card").focused).toBe(true);
    await v.click(HOME_TAB);
    expect(v.link("card").focused).toBe(false);
    expect(v.window.location.hash).toBe("");
    expect(v.tabs()).toEqual(["card"]);
  });

  test("a design renamed elsewhere keeps its tab: its name, its address, what a reload finds", async () => {
    const v = visit({ hash: `#${encodeURIComponent(path("card"))}`, tabs: [path("other")] });
    v.link("card").read();
    v.link("other").read();
    await settle();
    v.link("card").tells({ path: path("ticket") });
    v.link("other").tells({ path: path("another") });
    await settle();
    expect(v.tabs()).toEqual(["another", "ticket"]);
    expect(v.window.document.title).toBe("ticket — agentdesign");
    expect(v.window.location.hash).toBe(`#${encodeURIComponent(path("ticket"))}`);
    expect(JSON.parse(v.window.sessionStorage.getItem("opendesign.tabs") ?? "")).toEqual([
      path("another"),
      path("ticket"),
    ]);
    // Let go by the server, it is asked for where it is now, in the same tab.
    v.designs.ticket = v.designs.card!;
    v.link("card").become({ state: "closed" });
    v.answers["/sync/files"] = report(["ticket"]);
    await v.click(HOME_TAB);
    v.query(".od-home-card")!.dispatchEvent(
      new v.window.MouseEvent("dblclick", { bubbles: true }) as unknown as Event,
    );
    await settle();
    expect(v.tabs()).toEqual(["another", "ticket"]);
    expect(v.links.at(-1)?.path).toBe(path("ticket"));
  });

  test.each([true, false])(
    "the browser's own Back and Forward keys are left to it, on a design and on Home, on a Mac: %p (#111)",
    async (isMac) => {
      const v = visit({ hash: `#${encodeURIComponent(path("card"))}`, isMac });
      v.link("card").read();
      await settle();
      const left = () => [
        v.key("[", { metaKey: true }),
        v.key("]", { metaKey: true }),
        v.key("ArrowLeft", { altKey: true }),
        v.key("ArrowRight", { altKey: true }),
      ];
      expect(left()).toEqual([true, true, true, true]);
      // The page takes others.
      expect(v.key("a", isMac ? { metaKey: true } : { ctrlKey: true })).toBe(false);
      await v.click(HOME_TAB);
      expect(left()).toEqual([true, true, true, true]);
    },
  );

  test("Back to the address of a design renamed since finds its tab", async () => {
    const v = visit({ hash: `#${encodeURIComponent(path("card"))}` });
    v.link("card").read();
    await settle();
    await v.click(HOME_TAB);
    v.link("card").tells({ path: path("ticket") });
    v.window.location.hash = `#${encodeURIComponent(path("card"))}`;
    v.window.dispatchEvent(new v.window.PopStateEvent("popstate"));
    await settle();
    expect(v.tabs()).toEqual(["ticket"]);
    expect(v.window.location.hash).toBe(`#${encodeURIComponent(path("ticket"))}`);
  });

  test("a tab behind goes on following, and comes back with its page and selection", async () => {
    const v = visit({ hash: `#${encodeURIComponent(path("card"))}`, tabs: [path("other")] });
    await settle();
    expect(v.tabs()).toEqual(["other", "card"]);
    v.link("card").read();
    v.link("other").read();
    v.agent("card", "createPage", { name: "Second" });
    await settle();
    const { text } = v.designs.card!;
    v.key("a", { ctrlKey: true });
    const selected = v.link("card").selected;
    expect(selected).toHaveLength(1);

    await v.click(tabOf("other"));
    expect(v.texts()).toEqual(["Other"]);
    v.agent("card", "setText", { nodeId: text, text: "Changed behind" });
    expect(v.texts()).toEqual(["Other"]);
    expect(v.link("card").selected).toEqual(selected);

    await v.click(tabOf("card"));
    expect(v.texts()).toEqual(["Changed behind"]);
    expect(v.link("card").selected).toEqual(selected);
    expect(v.query('.od-layer-row[aria-selected="true"]')).not.toBeNull();
    // A tab closed leaves its document, and the next one takes its place.
    await v.click(`[data-tab][title="${path("card")}"] .od-tab-close`);
    expect(v.link("card").closed).toBe(true);
    expect(v.active()).toBe("other");
    expect(v.status()).toBeNull();
    expect(JSON.parse(v.window.sessionStorage.getItem("opendesign.tabs")!)).toEqual([
      path("other"),
    ]);
  });

  test("read again from the host, the design shows as it was looked at", async () => {
    const v = visit({ hash: `#${encodeURIComponent(path("card"))}` });
    v.link("card").read();
    await settle();
    v.key("a", { ctrlKey: true });
    const { selected } = v.link("card");
    expect(selected).toHaveLength(1);
    // Changed while the link was down.
    v.designs.card!.execute("setText", { nodeId: v.designs.card!.text, text: "Missed" });
    v.link("card").read();
    await settle();
    expect(v.texts()).toEqual(["Missed"]);
    expect(v.link("card").selected).toEqual(selected);
    expect(v.query('.od-layer-row[aria-selected="true"]')).not.toBeNull();
  });
});

describe("what the page is told and tells", () => {
  test("each image has the address of this view, and the document keeps its reference", async () => {
    const v = visit({ hash: `#${encodeURIComponent(path("card"))}` });
    const link = v.link("card");
    link.read();
    await settle();
    const address = `/sync/documents/d/1/images/${HASH}?view=v1`;
    expect(v.query(".od-canvas img")!.getAttribute("src")).toBe(address);
    expect(v.query(".od-canvas [data-od-id]")!.getAttribute("style")).toContain(address);
    const text = serializeDocument(link.client.document!);
    expect(text).toContain(`asset://${HASH}`);
    expect(text).not.toContain("view=");
    // Another opening of the file: another address.
    link.read();
    await settle();
    expect(v.query(".od-canvas img")!.getAttribute("src")).toContain("/2/images/");
  });

  test("a link that is down is said once it lasts, and what ends is explained", async () => {
    const v = visit({ hash: `#${encodeURIComponent(path("card"))}` });
    const link = v.link("card");
    expect(v.connection()).toBeNull();
    v.clock.advance(QUIET_LINK_MS);
    await settle();
    expect(v.connection()).toBe("Opening card…");
    link.read();
    await settle();
    expect(v.connection()).toBeNull();
    link.become({ state: "connecting" });
    v.clock.advance(BRIEF_OUTAGE_MS - 1);
    link.become({ state: "live" });
    v.clock.advance(BRIEF_OUTAGE_MS);
    await settle();
    expect(v.connection()).toBeNull();
    expect(v.said()).toBe("");
    link.become({ state: "connecting" });
    v.clock.advance(BRIEF_OUTAGE_MS);
    await settle();
    expect(v.connection()).toContain("Reconnecting to 127.0.0.1:7431…");
    // One notice: no bar takes room from the canvas for the same thing.
    expect([v.notice(), v.status()]).toEqual([null, null]);
    expect(v.texts()).toEqual(["Hello"]);
    link.become({ state: "live" });
    await settle();
    expect(v.connection()).toBeNull();
    expect(v.said()).toBe("Connected again: the design is up to date.");

    // Taken back from the person, in a session that goes on: who can repair it, and no word of the code.
    link.become({ state: "failed", reason: "access-ended", message: "It ended." });
    await settle();
    expect(v.status()).toBe(
      "You no longer have access to card. The owner of the server can give it back. " +
        "What shows here is how it was then.",
    );
    expect(v.connection()).toBeNull();
    link.become({ state: "failed", reason: "cannot-open", message: "It is no design." });
    expect(v.status()).toBe("card is no longer followed (cannot-open): It is no design.");
    await v.click(HOME_TAB);
    expect(v.status()).toBeNull();
    await v.click(tabOf("card"));
    expect(v.status()).toContain("no longer followed");
    // Opened again from Home, it gets a link of its own.
    await v.click(HOME_TAB);
    v.query(".od-home-card")!.dispatchEvent(
      new v.window.MouseEvent("dblclick", { bubbles: true }) as unknown as Event,
    );
    expect(v.links).toHaveLength(2);
    v.link("card").read();
    expect(v.status()).toBeNull();
    expect(v.tabs()).toEqual(["card"]);
  });

  test("a link that is down says whether the design still shows, and the person may retry", async () => {
    const v = visit({ hash: `#${encodeURIComponent(path("card"))}` });
    const link = v.link("card");
    link.become({ state: "connecting", stuck: "link" });
    v.clock.advance(QUIET_LINK_MS);
    await settle();
    expect(v.connection()).toBe("Reconnecting to 127.0.0.1:7431…card opens once it answers.");
    link.become({ state: "connecting", stuck: "text" });
    await settle();
    expect(v.connection()).toContain("The server answers, but does not give the design yet.");
    link.read();
    link.become({ state: "connecting", stuck: "link" });
    v.clock.advance(BRIEF_OUTAGE_MS);
    await settle();
    expect(v.connection()).toMatch(/card shows as it was on .*\d\d/);
    // There is no screen of the servers in a browser.
    const buttons = [...v.container.querySelectorAll(".od-connection button")];
    expect(buttons.map((one) => one.textContent)).toEqual(["Retry now"]);
    await v.click(".od-connection button");
    expect(link.links).toEqual(["retry"]);
    expect(v.query(".od-connection button")?.textContent).toBe("Trying…");
    // It failed the same way: that is no news, and it may be asked again.
    v.clock.advance(1_500);
    await settle();
    await settle();
    expect(v.query(".od-connection button")?.textContent).toBe("Retry now");
  });

  test("with a network again, every design is asked for at once, though its link seems fine", async () => {
    const v = visit({ tabs: [path("card"), path("other")] });
    v.link("card").read();
    v.window.dispatchEvent(new v.window.Event("online"));
    expect(v.links.map((link) => link.links)).toEqual([["retry"], ["retry"]]);
  });

  test("Home reads its list again while it shows, and says when the server is silent", async () => {
    const v = visit();
    await settle();
    v.answers["/sync/files"] = report(["card", "other", "third"], HASH);
    v.clock.advance(FILES_EVERY_MS);
    await settle();
    expect(v.container.querySelectorAll(".od-home-card")).toHaveLength(3);
    expect(v.query(".od-home-card img")!.getAttribute("src")).toBe(`/sync/files/${HASH}`);
    const files = v.answers["/sync/files"];
    delete v.answers["/sync/files"];
    v.clock.advance(FILES_EVERY_MS);
    await settle();
    expect(v.status()).toMatch(
      /^Could not read the designs, so these are those of .*\d.*: the server/,
    );
    expect(v.container.querySelectorAll(".od-home-card")).toHaveLength(3);
    v.answers["/sync/files"] = files;
    v.clock.advance(FILES_EVERY_MS);
    await settle();
    expect(v.status()).toBeNull();
  });

  test("what is missing is said once, again when it changes, and never more once closed", async () => {
    const v = visit({ hash: `#${encodeURIComponent(path("card"))}` });
    v.answers.missing = [HASH];
    v.link("card").read();
    await settle();
    v.clock.advance(EXPLAIN_AFTER_MS);
    await settle();
    const lines = () =>
      [...v.container.querySelectorAll(".od-message-box li")].map((line) => line.textContent);
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain("“Board”");
    // Another tab, then back: it is still to be read.
    await v.click(HOME_TAB);
    await v.click(tabOf("card"));
    expect(lines()).toHaveLength(1);
    await v.click('.od-message-box [aria-label="Close"]');
    expect(lines()).toEqual([]);
    await v.click(HOME_TAB);
    await v.click(tabOf("card"));
    v.agent("card", "setText", { nodeId: v.designs.card!.text, text: "More" });
    v.clock.advance(EXPLAIN_AFTER_MS);
    await settle();
    expect(lines()).toEqual([]);
    v.agent("card", "setStyles", {
      nodeIds: [v.designs.card!.text],
      declarations: [{ property: "font-family", value: "Nowhere, Arial" }],
    });
    v.clock.advance(EXPLAIN_AFTER_MS);
    await settle();
    expect(lines()).toHaveLength(2);
    expect(lines()[0]).toMatch(/“Nowhere” .* “Arial”/);
  });
});

describe("what comes late or not at all", () => {
  const card = `#${encodeURIComponent(path("card"))}`;

  test("only the chosen design remains active on a hidden page, and none on Home", async () => {
    const v = visit({ hash: card, tabs: [path("other")] });
    v.link("card").read();
    await settle();
    const { document } = v.window;
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new v.window.Event("visibilitychange"));
    expect(v.link("card").focused).toBe("hidden");
    expect(v.link("other").focused).toBe(false);
    await v.click(HOME_TAB);
    expect(v.link("card").focused).toBe(false);
    expect(v.link("other").focused).toBe(false);
  });

  test("let in again, each design is looked at as it was before", async () => {
    const v = visit({ hash: card, tabs: [path("other")] });
    v.link("card").read();
    await settle();
    for (const name of ["card", "other"]) {
      v.link(name).become({ state: "failed", reason: "access-ended", message: "It ended." });
    }
    const before = v.link("card");
    v.view.renew();
    expect(v.link("card")).not.toBe(before);
    expect(v.link("card").focused).toBe(true);
    expect(v.link("other").focused).toBe(false);
  });

  test("back on a window, its view is the one looked at again", async () => {
    const v = visit({ hash: card });
    v.link("card").read();
    await settle();
    // Another window of the browser took its place on the host: both are visible.
    v.link("card").focused = false;
    v.window.dispatchEvent(new v.window.Event("focus"));
    expect(v.link("card").focused).toBe(true);
  });

  test("a list slower than the time between two shows, and is asked once at a time", async () => {
    const v = visit();
    const { promise, resolve } = Promise.withResolvers<unknown>();
    v.answers["/sync/files"] = promise;
    await settle();
    const first = v.asked.filter((target) => target === "/sync/files").length;
    v.clock.advance(FILES_EVERY_MS);
    await settle();
    v.clock.advance(FILES_EVERY_MS);
    await settle();
    expect(v.asked.filter((target) => target === "/sync/files")).toHaveLength(first + 1);
    resolve(report(["late"]));
    await settle();
    expect(v.container.querySelector(".od-home-name")?.textContent).toBe("late");
    v.answers["/sync/files"] = report(["later"]);
    v.clock.advance(FILES_EVERY_MS);
    await settle();
    expect(v.container.querySelector(".od-home-name")?.textContent).toBe("later");
  });

  test("the Library is asked again until it answers, whatever else does meanwhile", async () => {
    const v = visit();
    await settle();
    // The designs are read again between two tries.
    v.clock.advance(FILES_EVERY_MS / 2);
    v.key("k", { ctrlKey: true });
    await settle();
    const search = v.query<HTMLInputElement>(".od-palette input")!;
    search.value = "Image Library";
    search.dispatchEvent(new v.window.Event("input", { bubbles: true }) as unknown as Event);
    await settle();
    search.dispatchEvent(
      new v.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }) as unknown as Event,
    );
    await settle();
    const asked = () => v.asked.filter((target) => target === "/sync/library").length;
    expect(asked()).toBe(1);
    expect(v.status()).toContain("Could not read the images");
    for (let i = 0; i < 4; i++) {
      v.clock.advance(FILES_EVERY_MS / 2);
      // oxlint-disable-next-line no-await-in-loop -- one tick of the clock after the other
      await settle();
    }
    expect(asked()).toBe(3);
    expect(v.status()).toContain("Could not read the images");
    v.answers["/sync/library"] = { known: true, images: [], files: [], unused: [] };
    v.clock.advance(FILES_EVERY_MS);
    await settle();
    expect(asked()).toBe(4);
    expect(v.status()).toBeNull();
  });

  test("a link that is back asks again for the images that failed, and for what is missing", async () => {
    const v = visit({ hash: card });
    const link = v.link("card");
    link.read();
    await settle();
    v.clock.advance(EXPLAIN_AFTER_MS);
    await settle();
    const image = v.query(".od-canvas img")!;
    const sources: string[] = [];
    const set = image.setAttribute.bind(image);
    image.setAttribute = (name: string, value: string) => {
      if (name === "src") sources.push(value);
      set(name, value);
    };
    const looks = () => v.asked.filter((target) => target.includes("/missing-images")).length;
    const before = looks();
    link.become({ state: "connecting" });
    image.dispatchEvent(new v.window.Event("error") as unknown as Event);
    link.become({ state: "live" });
    v.clock.advance(EXPLAIN_AFTER_MS);
    await settle();
    expect(sources).toEqual([image.getAttribute("src")!]);
    expect(looks()).toBe(before + 1);
    // One that shows is left alone.
    image.dispatchEvent(new v.window.Event("load") as unknown as Event);
    link.become({ state: "connecting" });
    link.become({ state: "live" });
    expect(sources).toHaveLength(1);
  });

  test("an image the server has again is asked for as its message goes", async () => {
    const v = visit({ hash: card });
    v.answers.missing = [HASH];
    v.link("card").read();
    await settle();
    v.clock.advance(EXPLAIN_AFTER_MS);
    await settle();
    expect(v.query(".od-message-box")).not.toBeNull();
    const image = v.query(".od-canvas img")!;
    image.dispatchEvent(new v.window.Event("error") as unknown as Event);
    const sources: string[] = [];
    const set = image.setAttribute.bind(image);
    image.setAttribute = (name: string, value: string) => {
      if (name === "src") sources.push(value);
      set(name, value);
    };
    const change = async (text: string) => {
      v.agent("card", "setText", { nodeId: v.designs.card!.text, text });
      v.clock.advance(EXPLAIN_AFTER_MS);
      await settle();
    };
    await change("Still missing");
    expect(sources).toEqual([]);
    v.answers.missing = [];
    await change("There");
    expect(sources).toEqual([image.getAttribute("src")!]);
    expect(v.query(".od-message-box")).toBeNull();
  });

  test("a thumbnail that failed is asked again, less and less often", async () => {
    const v = visit();
    v.answers["/sync/files"] = report(["card"], HASH);
    v.clock.advance(FILES_EVERY_MS);
    await settle();
    v.clock.advance(FILES_EVERY_MS);
    await settle();
    const image = () => v.query(".od-home-thumb img");
    const fail = async () => {
      image()!.dispatchEvent(new v.window.Event("error") as unknown as Event);
      await settle();
      expect(image()).toBeNull();
      expect(v.query(".od-home-thumb")!.textContent).toBe("No preview");
    };
    const wait = async (ms: number) => {
      v.clock.advance(ms);
      await settle();
    };
    await fail();
    await wait(THUMBNAIL_AGAIN_MS - 1);
    expect(image()).toBeNull();
    await wait(1);
    expect(image()).not.toBeNull();
    await fail();
    await wait(THUMBNAIL_AGAIN_MS);
    expect(image()).toBeNull();
    await wait(THUMBNAIL_AGAIN_MS);
    expect(image()!.getAttribute("src")).toBe(`/sync/files/${HASH}`);
  });

  test("a font whose file does not load is said, and asked again once the link is back", async () => {
    let made = 0;
    const v = visit({
      hash: card,
      make: () => ({ loaded: ++made === 1 ? Promise.reject(new Error("404")) : null }) as never,
    });
    v.answers["/sync/fonts"] = [
      { family: "Lora", weight: 400, style: "normal", src: `font://${HASH}` },
    ];
    v.designs.card!.execute("setStyles", {
      nodeIds: [v.designs.card!.text],
      declarations: [{ property: "font-family", value: "Lora, Arial" }],
    });
    const link = v.link("card");
    link.read();
    await settle();
    v.clock.advance(EXPLAIN_AFTER_MS);
    await settle();
    expect(made).toBe(1);
    const lines = () =>
      [...v.container.querySelectorAll(".od-message-box li")].map((line) => line.textContent);
    expect(lines()).toEqual([
      "The file of the font “Lora” did not load from the server: its text shows in “Arial” and " +
        "may wrap differently.",
    ]);
    link.become({ state: "connecting" });
    link.become({ state: "live" });
    v.clock.advance(EXPLAIN_AFTER_MS);
    await settle();
    expect(made).toBe(2);
    expect(lines()).toEqual([]);
  });
});

test("where the server grants no write, nothing on the page asks for one: keys, panels, comments", async () => {
  const v = visit({ hash: `#${encodeURIComponent(path("card"))}` });
  const { text } = v.designs.card!;
  v.agent("card", "addComment", { nodeId: text, text: "Look" });
  v.link("card").read();
  await settle();
  const before = serializeDocument(v.link("card").client.document!);
  v.key("a", { ctrlKey: true });
  await settle();
  // The client of the test throws: nothing even asks.
  for (const key of ["Delete", "ArrowRight", "Enter", "f", "t", "c"]) v.key(key);
  for (const key of ["z", "d"]) v.key(key, { ctrlKey: true });
  // A drag of a node, one of its corner, two presses on a text: it is selected, no more.
  const viewport = v.query(".od-viewport")!;
  const pointer = (type: string, x: number, y: number) =>
    viewport.dispatchEvent(
      new v.window.PointerEvent(type, {
        bubbles: true,
        cancelable: true,
        pointerId: 1,
        button: 0,
        clientX: x,
        clientY: y,
      }) as unknown as Event,
    );
  // Nothing is selected first: a press inside what is would stay on it.
  pointer("pointerdown", 300, 300);
  pointer("pointerup", 300, 300);
  for (const [x, y] of [
    [20, 15],
    [59, 29],
  ] as const) {
    pointer("pointerdown", x, y);
    pointer("pointermove", x + 30, y + 30);
    pointer("pointerup", x + 30, y + 30);
  }
  pointer("pointerdown", 20, 15);
  pointer("pointerup", 20, 15);
  expect(v.link("card").selected).toEqual([text]);
  viewport.dispatchEvent(
    new v.window.MouseEvent("dblclick", {
      bubbles: true,
      clientX: 20,
      clientY: 15,
    }) as unknown as Event,
  );
  await settle();
  expect(v.link("card").selected).toEqual([text]);
  expect(v.query(".ProseMirror")).toBeNull();
  const right = v.query('.od-panel[data-side="right"]')!;
  expect(right.querySelectorAll("fieldset[disabled]").length).toBeGreaterThan(0);
  for (const field of right.querySelectorAll("input, select, textarea")) {
    expect(field.closest("fieldset[disabled]")).not.toBeNull();
  }
  const left = v.query('.od-panel[data-side="left"]')!;
  expect(left.querySelectorAll(".od-layer-flag, .od-page-delete, .od-page-add")).toHaveLength(0);
  expect(left.querySelectorAll('[draggable="true"]')).toHaveLength(0);
  const pin = v.query<HTMLButtonElement>(".od-comment-pin");
  expect(pin).not.toBeNull();
  pin!.click();
  expect(v.query(".od-comment-text")!.textContent).toBe("Look");
  expect(v.container.querySelectorAll(".od-comments textarea, .od-comment-actions")).toHaveLength(
    0,
  );
  expect(serializeDocument(v.link("card").client.document!)).toBe(before);
});

test("where the server grants no write, the notes are there to read and copy, or said to be none", async () => {
  const v = visit({ hash: `#${encodeURIComponent(path("card"))}` });
  v.link("card").read();
  await settle();
  const section = () => v.query('[data-section="notes"]')!;
  expect(section().textContent).toContain("This design has no notes.");
  expect(section().querySelector("textarea")).toBeNull();
  v.agent("card", "setNotes", { text: "Calm." });
  v.link("card").read();
  await settle();
  const field = section().querySelector("textarea")!;
  expect([field.value, field.readOnly, field.disabled]).toEqual(["Calm.", true, false]);
});

const row = (v: ReturnType<typeof visit>) => v.query(".od-sharing")!.textContent;
const button = (v: ReturnType<typeof visit>, label: string) =>
  [...v.container.querySelectorAll<HTMLButtonElement>(".od-sharing button")].find(
    ({ textContent }) => textContent === label,
  );

describe("a design the page may change", () => {
  const card = `#${encodeURIComponent(path("card"))}`;
  async function edited() {
    const v = visit({ hash: card, writes: true });
    const link = v.link("card");
    link.read();
    link.edits("self");
    await settle();
    return { v, link };
  }
  const conflict = { ok: false, reason: "conflict", message: "No." } as const;

  test("a pending field guards reload and survives another view taking over", async () => {
    const { v, link } = await edited();
    const field = v.query<HTMLInputElement>('input[aria-label="Page name"]')!;
    const leaves = () =>
      v.window.dispatchEvent(new v.window.Event("beforeunload", { cancelable: true }));
    field.focus();
    expect(leaves()).toBe(true);
    field.value = "Still typing";
    field.dispatchEvent(new v.window.Event("input", { bubbles: true }) as unknown as Event);
    expect(leaves()).toBe(false);
    link.edits("other");
    await settle();
    expect(row(v)).toContain("Page name");
    expect(row(v)).toContain("Still typing");
    expect(leaves()).toBe(false);
    expect(link.asks).toEqual([]);
    await v.click(HOME_TAB);
    expect(row(v)).toBe("");
    await v.click(tabOf("card"));
    expect(row(v)).toContain("Still typing");
    button(v, "Discard")!.click();
    await settle();
    expect(leaves()).toBe(true);
  });

  test("leaving for Home settles a field or keeps its refused text", async () => {
    const { v, link } = await edited();
    const enter = (value: string) => {
      const field = v.query<HTMLInputElement>('input[aria-label="Page name"]')!;
      field.value = value;
      field.dispatchEvent(new v.window.Event("input", { bubbles: true }) as unknown as Event);
    };
    enter("Renamed");
    await v.click(HOME_TAB);
    expect(link.asks).toEqual(["renamePage"]);
    await v.click(tabOf("card"));
    enter(" ");
    await v.click(HOME_TAB);
    await v.click(tabOf("card"));
    expect(row(v)).toContain("Page name");
    expect(link.asks).toEqual(["renamePage"]);
  });

  test("changes at once, before any answer, and its undo is asked of the server", async () => {
    const { v, link } = await edited();
    expect(row(v)).toBe("");
    v.key("a", { ctrlKey: true });
    v.key("Delete");
    await settle();
    expect(v.texts()).toEqual([]);
    expect(link.asks).toEqual(["deleteNodes"]);
    // The copy the server confirmed is as it was.
    expect(serializeDocument(link.client.document!)).toBe(serializeDocument(v.designs.card!.doc));
    v.key("z", { ctrlKey: true });
    v.key("y", { ctrlKey: true });
    expect(link.asks).toEqual(["deleteNodes", "undo", "redo"]);
  });

  test("another view edits is only followed, until the person asks to edit it here", async () => {
    const { v, link } = await edited();
    v.key("a", { ctrlKey: true });
    const { selected } = link;
    expect(selected).toHaveLength(1);
    link.edits("other");
    await settle();
    expect(row(v)).toContain("Another view is editing this design");
    expect(link.selected).toEqual(selected);
    for (const key of ["Delete", "ArrowRight", "Enter"]) v.key(key);
    v.key("z", { ctrlKey: true });
    expect(link.asks).toEqual([]);
    expect(v.query('.od-toolbar [aria-label^="Text"]')).toBeNull();
    link.edits("nobody");
    await settle();
    expect(row(v)).toContain("no other one edits it");
    button(v, "Edit here")!.click();
    expect(link.asks).toEqual(["take-over"]);
    link.edits("self");
    await settle();
    expect(row(v)).toBe("");
    expect(link.selected).toEqual(selected);
    v.key("Delete");
    expect(link.asks).toEqual(["take-over", "deleteNodes"]);
  });

  test("gives the choice back with the right to edit", async () => {
    const { v, link } = await edited();
    const commands = [
      {
        name: "setText",
        input: { nodeId: v.designs.card!.text, text: "Mine" },
        copied: [],
        created: [],
      },
    ];
    const keep = () =>
      [...v.query(".od-layer-card")!.querySelectorAll("button")].find(
        ({ textContent }) => textContent === "Keep mine",
      )!;
    link.edits("other");
    link.client.setAside(1, { kind: "edit", ids: "abcdef1", entry: "gesture", commands }, conflict);
    await settle();
    expect(keep().disabled).toBe(true);
    link.edits("self");
    await settle();
    expect(keep().disabled).toBe(false);
  });

  test("keeps what the server did not take, until the person makes it again or drops it", async () => {
    const { v, link } = await edited();
    const { text } = v.designs.card!;
    const leaves = () => {
      const event = new v.window.Event("beforeunload", { cancelable: true });
      v.window.dispatchEvent(event);
      return !event.defaultPrevented;
    };
    const draft = (n: number, nodeId: string) => {
      const commands = ["Ty", "Typed"].map((typed) => ({
        name: "setText",
        input: { nodeId, text: typed },
        copied: [],
        created: [],
      }));
      const edit = { kind: "edit", ids: `abcdef${n}`, entry: "gesture", commands } as const;
      link.client.setAside(n, edit, conflict);
    };
    expect(leaves()).toBe(true);
    draft(1, text);
    draft(2, "gone");
    draft(3, "gone");
    await settle();
    expect(row(v)).toContain("You and someone else both changed “Hello”.");
    const choice = () => v.query(".od-layer-card")?.textContent;
    expect(choice()).toContain("“Hello”.YoursTypedNowHelloKeep mine");
    expect(row(v)).toContain("1 of 3");
    expect(leaves()).toBe(false);
    // Not on another tab, and still there on the way back.
    await v.click(HOME_TAB);
    expect(row(v)).toBe("");
    await v.click(tabOf("card"));
    expect(v.texts()).toEqual(["Hello"]);

    // The server reads the file again: until the page has it, what is made is refused (#270).
    link.become({ state: "connecting" });
    await settle();
    expect(button(v, "Make it again")!.disabled).toBe(true);
    link.become({ state: "live" });
    await settle();
    expect(button(v, "Make it again")).toBeUndefined();
    [...v.query(".od-layer-card")!.querySelectorAll("button")]
      .find(({ textContent }) => textContent === "Keep mine")!
      .click();
    await settle();
    expect(v.texts()).toEqual(["Typed"]);
    expect(link.asks).toEqual(["setText,setText"]);
    expect(row(v)).toContain("1 of 2");
    // What it was on was never there: there is nothing to show beside it.
    expect(choice()).toBe("");
    button(v, "Make it again")!.click();
    await settle();
    expect(row(v)).toContain("It could not be made again");
    expect(link.asks).toHaveLength(1);
    button(v, "Discard all")!.click();
    await settle();
    expect(row(v)).toBe("");
    expect(leaves()).toBe(true);
  });

  test("says that an image cannot be added from here, instead of waiting for it", async () => {
    const { v } = await edited();
    v.key("a", { ctrlKey: true });
    const data = {
      types: ["text/html"],
      files: [],
      items: [],
      getData: (type: string) =>
        type === "text/html" ? '<p>Pasted</p><img src="https://a.example/x.png">' : "",
    };
    const event = new v.window.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: data });
    v.window.document.body.dispatchEvent(event);
    await settle();
    expect(v.texts()).toContain("Pasted");
    expect(v.query(".od-message-box")!.textContent).toContain("cannot add images");
  });

  /** The page of `card`, its artboard selected, with a clipboard that `writeClipboard` writes. */
  async function copying(given: NonNullable<Parameters<typeof visit>[0]>["given"]) {
    const v = visit({ hash: card, writes: true, given });
    const link = v.link("card");
    link.read();
    link.edits("self");
    await settle();
    v.key("a", { ctrlKey: true });
    const clipboard: Record<string, string> = {};
    /** Selects what is deepest at a point of the canvas. */
    const press = (x: number, y: number) => {
      // A press inside what is selected would stay on it.
      if (x < 300) press(300, 300);
      for (const type of ["pointerdown", "pointerup"]) {
        v.query(".od-viewport")!.dispatchEvent(
          new v.window.PointerEvent(type, {
            pointerId: 1,
            button: 0,
            clientX: x,
            clientY: y,
            ctrlKey: x < 300,
            bubbles: true,
          }) as unknown as Event,
        );
      }
    };
    return {
      v,
      clipboard,
      press,
      /** Opens another design, which the page may change. */
      async show(name: string) {
        v.window.location.hash = `#${encodeURIComponent(path(name))}`;
        v.window.dispatchEvent(new v.window.Event("hashchange"));
        v.link(name).read();
        v.link(name).edits("self");
        await settle();
      },
      selectText() {
        press(20, 15);
        expect(v.link("card").selected).toEqual([v.designs.card!.text]);
      },
      async send(type: "copy" | "cut" | "paste", files: File[] = []) {
        const event = new v.window.Event(type, { bubbles: true, cancelable: true });
        const clipboardData = {
          files,
          getData: (kind: string) => clipboard[kind] ?? "",
          setData: (kind: string, text: string) => (clipboard[kind] = text),
        };
        Object.defineProperty(event, "clipboardData", { value: clipboardData });
        (v.window.document.activeElement ?? v.window.document.body).dispatchEvent(event);
        await settle();
      },
    };
  }

  test("a copy reads its images from its own server, and the page puts them on the clipboard", async () => {
    const read: string[] = [];
    const written: string[] = [];
    const c = await copying({
      readImage: async (address) => {
        read.push(address);
        return new Uint8Array([1, 2, 3]);
      },
      writeClipboard: async (html) => void written.push(html),
    });
    await c.send("copy");
    expect(read).toHaveLength(1);
    expect(read[0]).toContain(`/images/${HASH}`);
    expect(written).toHaveLength(1);
    const whole = readCopiedLayers(written[0]);
    expect(typeof whole === "object" && whole.images.get(HASH)).toEqual({ data: "AQID" });
    // Nothing of where it was read.
    expect(decodeURIComponent(written[0]!)).not.toContain("/sync/");
    expect(c.v.query(".od-message-box")).toBeNull();
  });

  test("a clipboard the browser keeps from the page is said, and a paste here has all of it", async () => {
    const c = await copying({
      readImage: async () => new Uint8Array([1, 2, 3]),
      writeClipboard: () => Promise.reject(new Error("NotAllowedError")),
    });
    await c.send("copy");
    expect(c.v.query(".od-message-box")!.textContent).toContain("did not take their images");
    const [before] = c.v.texts();
    await c.send("paste");
    // No image loads here: the size of this one is waited for, then done without.
    for (let looks = 0; looks < 2; looks++) {
      c.v.clock.advance(20_000);
      // oxlint-disable-next-line no-await-in-loop -- whether it shows, then its size
      await settle();
    }
    expect(c.v.texts()).toEqual([before!, before!]);
  });

  test.each(["open", "closed"])(
    "a cut whose images come while another design shows, its own still %s",
    async (own) => {
      const reading = Promise.withResolvers<Uint8Array | null>();
      const c = await copying({
        readImage: () => reading.promise,
        writeClipboard: async () => undefined,
      });
      const { v } = c;
      await c.send("cut");
      await c.show("other");
      if (own === "closed") v.link("card").client.close();
      reading.resolve(new Uint8Array([1, 2, 3]));
      await settle();
      expect(v.texts()).toEqual(["Other"]);
      expect(v.link("other").asks).toEqual([]);
      const said = v.query(".od-message-box")?.textContent;
      if (own === "closed") {
        expect(v.link("card").asks).toEqual([]);
        expect(said).toContain("The layers were copied, not cut");
        expect(said).toContain("Their design was closed");
        return;
      }
      expect(v.link("card").asks).toEqual(["deleteNodes"]);
      expect(said).toBeUndefined();
      await v.click(tabOf("card"));
      expect(v.texts()).toEqual([]);
    },
  );

  test("layers of another design with the same IDs are not those copied: a paste goes inside", async () => {
    const c = await copying({});
    const { v } = c;
    const made = ["card", "other"].map((name) => {
      const { output } = v.designs[name]!.execute("createNode", {
        parent: v.designs[name]!.board,
        type: "Frame",
        tag: "section",
      });
      return output.nodeId!;
    });
    // Two designs made of one file.
    expect(made[0]).toBe(made[1]!);
    v.link("card").read();
    await settle();
    c.press(80, 80);
    expect(v.link("card").selected).toEqual([made[0]!]);
    await c.send("copy");
    await c.show("other");
    c.press(80, 80);
    expect(v.link("other").selected).toEqual([made[0]!]);
    await c.send("paste");
    expect(v.container.querySelectorAll(".od-canvas section section")).toHaveLength(1);
  });

  test.each(["layers with no image", "a text of a field"])(
    "%s copied while the images of a copy are read are not replaced by it",
    async (since) => {
      const reading = Promise.withResolvers<Uint8Array | null>();
      const written: string[] = [];
      const c = await copying({
        readImage: () => reading.promise,
        writeClipboard: async (html) => void written.push(html),
      });
      await c.send("copy");
      if (since === "layers with no image") {
        // The text of the board: a click goes into the board, then to it.
        c.selectText();
        await c.send("copy");
        const second = readCopiedLayers(c.clipboard["text/html"]);
        expect(typeof second === "object" && second.images.size).toBe(0);
      } else {
        const field = c.v.query<HTMLInputElement>('.od-panel[data-side="right"] input')!;
        field.focus();
        field.value ||= "12";
        field.select();
        await c.send("copy");
      }
      reading.resolve(new Uint8Array([1, 2, 3]));
      await settle();
      expect(written).toEqual([]);
      expect(c.v.query(".od-message-box")).toBeNull();
    },
  );

  test("an image pasted goes to a server that takes it", async () => {
    const sent: Uint8Array[] = [];
    const c = await copying({
      addImage: async (bytes) => {
        sent.push(bytes);
        return { ok: true, src: `asset://${HASH}`, width: 20, height: 10 };
      },
    });
    const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
    await c.send("paste", [new File([bytes], "a.png", { type: "image/png" })]);
    expect(sent).toEqual([bytes]);
    expect(c.v.query(".od-message-box")).toBeNull();
  });
});

/** What a drag of an artboard and an arrow key ask of the app, in the editor alone. */
function started(readOnly: boolean): string[] {
  const { window, container } = page();
  const { doc } = design("Hello");
  const calls: string[] = [];
  const refused = { ok: false, reason: "test", message: "Not here." } as const;
  const created = createEditor(container, doc, {
    isMac: false,
    readOnly,
    measure,
    runCommand(name) {
      calls.push(name);
      return refused;
    },
    gesture: {
      begin: () => calls.push("begin"),
      run(name) {
        calls.push(name);
        return refused;
      },
      end: () => {},
      touch: () => calls.push("touch"),
      active: () => false,
      history: () => {},
    },
  });
  const viewport = container.querySelector(".od-viewport")!;
  const init = { bubbles: true, cancelable: true, pointerId: 1, button: 0 };
  for (const [type, at] of [
    ["pointerdown", 50],
    ["pointerup", 50],
    ["pointerdown", 50],
    ["pointermove", 80],
    ["pointerup", 80],
  ] as const) {
    viewport.dispatchEvent(
      new window.PointerEvent(type, { ...init, clientX: at, clientY: at }) as unknown as Event,
    );
  }
  window.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  created.destroy();
  return calls;
}

test("a read-only editor starts no gesture: a drag, an arrow key; one that writes does", () => {
  expect(started(false)).toContain("begin");
  expect(started(true)).toEqual([]);
});

describe("what agents did in a design behind another tab", () => {
  test("is told and gone through in the page, which has no Agents panel, to who may only read too", async () => {
    const v = visit({ hash: `#${encodeURIComponent(path("card"))}` });
    v.link("card").read();
    await settle();
    v.window.location.hash = `#${encodeURIComponent(path("other"))}`;
    v.window.dispatchEvent(new v.window.Event("hashchange"));
    await settle();
    v.link("other").read();
    await settle();
    v.agent("card", "setNodeProps", { nodeIds: [v.designs.card!.board], name: "Checkout" });
    expect(v.query(".od-away-card")).toBeNull();
    await v.click(tabOf("card"));
    await settle();
    const card = () => v.query(".od-away-card")?.textContent;
    const press = async (words: string) => {
      const buttons = [...v.container.querySelectorAll<HTMLElement>(".od-away-card button")];
      buttons.find(({ textContent }) => textContent === words)!.click();
      await settle();
    };
    expect(card()).toContain("claude changed 1 board.");
    expect(v.link("card").selected).toEqual([]);
    await press("Review changes");
    expect(card()).toContain("Checkout");
    expect(card()).toContain("1 of 1 · Changed by claude");
    expect(v.link("card").selected).toEqual([v.designs.card!.board]);
    // Another tab, and back: they are still at it.
    await v.click(tabOf("other"));
    expect(card()).toBeUndefined();
    await v.click(tabOf("card"));
    expect(card()).toContain("Checkout");
    await press("Back to my view");
    expect(v.link("card").selected).toEqual([]);
    expect(card()).toContain("claude changed 1 board.");
  });
});
