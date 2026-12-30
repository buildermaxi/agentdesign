import { describe, expect, test } from "bun:test";
import {
  type AgentsReport,
  type BridgeApi,
  type MainMessage,
  type ProjectEntry,
  type ProjectsReport,
  type RendererMessage,
  thumbnailPath,
} from "@opendesign/core";
import { startRenderer } from "../src/app.ts";
import { CONNECT_AGENT, shownProjects } from "../src/home.tsx";
import { folderLabel } from "../src/place-names.ts";
import { timeAgo, timeAt } from "../src/time-ago.ts";
import { placesOf, SHOP } from "./places.ts";
import { page, settle } from "./helpers.ts";
import { localHost } from "./local-host.ts";

const NOW = Date.parse("2026-12-14T12:00:00.000Z");
const HOUR = 3_600_000;

const project = (name: string, partial: Partial<ProjectEntry> = {}): ProjectEntry => ({
  path: `/Documents/agentdesign/${name}.opendesign`,
  name,
  modified: new Date(NOW - HOUR).toISOString(),
  opened: null,
  pages: 1,
  missing: false,
  empty: false,
  thumbnail: null,
  ...partial,
});

/** Three files of the projects folder and one known elsewhere, deleted since. */
const REPORT: ProjectsReport = {
  folder: "/Documents/agentdesign",
  home: "/Users/me",
  projects: [
    project("Wallet", {
      modified: new Date(NOW - 9 * 24 * HOUR).toISOString(),
      opened: new Date(NOW - 2 * HOUR).toISOString(),
      pages: 3,
      thumbnail: "a".repeat(64),
    }),
    project("Change", { modified: new Date(NOW - 4 * HOUR).toISOString(), pages: 2 }),
    project("Ciel", { modified: new Date(NOW - 10 * 24 * HOUR).toISOString() }),
    project("Gone", {
      path: "/elsewhere/Gone.opendesign",
      modified: null,
      pages: null,
      missing: true,
    }),
  ],
};

function home(options: { dropped?: string } = {}) {
  const { window, container } = page();
  const sent: RendererMessage[] = [];
  let listener: ((message: unknown) => void) | undefined;
  const bridge: BridgeApi = {
    send: (message) => sent.push(structuredClone(message)),
    onMessage: (callback) => {
      listener = callback;
    },
    pathForFile: () => options.dropped ?? "",
  };
  const renderer = startRenderer({ bridge, container, now: () => NOW });
  const host = localHost(() => renderer, { now: () => NOW });
  const deliver = (message: MainMessage) => listener?.(message);
  // As the main process does, once the page is there.
  deliver({ type: "places", report: placesOf() });
  const root = () => container.querySelector<HTMLElement>(".od-home");
  const cards = () => [...container.querySelectorAll<HTMLElement>(".od-home-card")];
  const names = () => cards().map((card) => card.querySelector(".od-home-name")?.textContent);
  /** A card by its file's name: its title is the file's path. */
  const card = (name: string) =>
    cards().find((candidate) => candidate.title.endsWith(`/${name}.opendesign`))!;
  const button = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>(".od-home button")].find(
      (candidate) => candidate.textContent === label,
    );
  const sentOf = <T extends RendererMessage["type"]>(type: T) =>
    sent.filter(
      (message): message is Extract<RendererMessage, { type: T }> => message.type === type,
    );
  const report = async (value: ProjectsReport = REPORT, message: string | null = null) => {
    deliver({ type: "projects", report: value, message });
    await settle();
  };
  const click = async (
    target: HTMLElement,
    init: { ctrlKey?: boolean; shiftKey?: boolean } = {},
  ) => {
    target.dispatchEvent(
      new window.MouseEvent("click", { bubbles: true, ...init }) as unknown as Event,
    );
    await settle();
  };
  /** Opens the menu of the button named `label`, and picks the option `value`. */
  const pick = async (label: string, value: string) => {
    await click(container.querySelector<HTMLElement>(`.od-home [aria-label="${label}"]`)!);
    await click(container.querySelector<HTMLElement>(`.od-option[data-value="${value}"]`)!);
  };
  const key = async (target: HTMLElement, name: string) => {
    target.dispatchEvent(
      new window.KeyboardEvent("keydown", {
        key: name,
        bubbles: true,
        cancelable: true,
      }) as unknown as Event,
    );
    await settle();
  };
  return {
    window,
    container,
    renderer,
    host,
    sent,
    deliver,
    root,
    cards,
    names,
    card,
    button,
    sentOf,
    report,
    click,
    pick,
    key,
  };
}

describe("the Home screen", () => {
  test("is what the window shows with no document, and asks for its list at once", async () => {
    const h = home();
    await settle();
    expect(h.sentOf("projects-read")).toHaveLength(1);
    expect(h.root()?.textContent).toContain("Reading your projects…");
    await h.report();
    // Four cards: the three of the folder and the known one, missing.
    expect(h.cards()).toHaveLength(4);
    expect(h.container.querySelector(".od-home-files")?.textContent).toBe("4 files");
    expect(h.container.querySelector(".od-home-path")?.textContent).toBe("/Documents/agentdesign");
    const wallet = h.card("Wallet");
    expect(wallet.textContent).toContain("3 pages · Edited 9 days ago");
    expect(wallet.querySelector("img")?.getAttribute("src")).toBe(thumbnailPath("a".repeat(64)));
    const gone = h.card("Gone");
    expect(gone.hasAttribute("data-missing")).toBe(true);
    expect(gone.textContent).toContain("Missing: no longer on disk");
  });

  test("hides while a document is open, and comes back when it closes", async () => {
    const h = home();
    await h.report();
    h.host.load();
    await settle();
    expect(h.container.querySelector<HTMLElement>(".od-empty")?.hidden).toBe(true);
    // Loaded: no listing for a Home that is not shown.
    expect(h.sentOf("projects-read")).toHaveLength(1);
    h.renderer.leave();
    await settle();
    expect(h.container.querySelector<HTMLElement>(".od-empty")?.hidden).toBe(false);
    // The main process sends the list once no document is open: nothing to ask.
    expect(h.sentOf("projects-read")).toHaveLength(1);
  });

  test("sorts by last opened, last changed or name, and filters by name", async () => {
    const h = home();
    await h.report();
    // Last opened first: Wallet; then the others by their last change, the missing one last.
    expect(h.names()).toEqual(["Wallet", "Change", "Ciel", "Gone"]);
    const select = h.container.querySelector<HTMLSelectElement>(".od-home-tools select")!;
    select.value = "name";
    select.dispatchEvent(new h.window.Event("change", { bubbles: true }) as unknown as Event);
    await settle();
    expect(h.names()).toEqual(["Change", "Ciel", "Gone", "Wallet"]);
    select.value = "modified";
    select.dispatchEvent(new h.window.Event("change", { bubbles: true }) as unknown as Event);
    await settle();
    expect(h.names()).toEqual(["Change", "Wallet", "Ciel", "Gone"]);
    const search = h.container.querySelector<HTMLInputElement>(".od-home-search input")!;
    search.value = "CI";
    search.dispatchEvent(new h.window.Event("input", { bubbles: true }) as unknown as Event);
    await settle();
    expect(h.names()).toEqual(["Ciel"]);
    search.value = "zzz";
    search.dispatchEvent(new h.window.Event("input", { bubbles: true }) as unknown as Event);
    await settle();
    expect(h.root()?.textContent).toContain("No file name holds “zzz”.");
  });

  test("opens a card on double-click or Enter, never a missing one", async () => {
    const h = home();
    await h.report();
    h.card("Change").dispatchEvent(
      new h.window.MouseEvent("dblclick", { bubbles: true }) as unknown as Event,
    );
    await h.key(h.card("Wallet"), "Enter");
    h.card("Gone").dispatchEvent(
      new h.window.MouseEvent("dblclick", { bubbles: true }) as unknown as Event,
    );
    await settle();
    expect(h.sentOf("projects-open").map((message) => message.path)).toEqual([
      "/Documents/agentdesign/Change.opendesign",
      "/Documents/agentdesign/Wallet.opendesign",
    ]);
  });

  test("renames in place: a name it refuses stays in the field, a taken one is refused by the app", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Change"));
    await h.click(h.button("Rename")!);
    const field = h.card("Change").querySelector<HTMLInputElement>("input")!;
    expect(field.value).toBe("Change");
    field.value = "a/b";
    await h.key(field, "Enter");
    expect(h.card("Change").textContent).toContain("A name cannot hold");
    expect(h.sentOf("projects-rename")).toEqual([]);
    field.value = "Wallet";
    await h.key(field, "Enter");
    expect(h.sentOf("projects-rename")).toEqual([
      { type: "projects-rename", path: "/Documents/agentdesign/Change.opendesign", name: "Wallet" },
    ]);
    // The main process refuses it; the message shows in the window, never in a native dialog.
    await h.report(REPORT, "Could not rename Change.opendesign: Wallet.opendesign already exists.");
    expect(h.root()?.querySelector(".od-home-message")?.textContent).toBe(
      "Could not rename Change.opendesign: Wallet.opendesign already exists.",
    );
  });

  test("duplicates and reveals the selected file", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Ciel"));
    await h.click(h.button("Duplicate")!);
    await h.click(h.button("Show in Folder")!);
    expect(h.sentOf("projects-duplicate")).toEqual([
      { type: "projects-duplicate", path: "/Documents/agentdesign/Ciel.opendesign" },
    ]);
    expect(h.sentOf("projects-reveal")).toEqual([
      { type: "projects-reveal", path: "/Documents/agentdesign/Ciel.opendesign" },
    ]);
  });

  test("moves several selected files to the Trash once confirmed in the window", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Change"));
    await h.click(h.card("Ciel"), { ctrlKey: true });
    expect(h.root()?.textContent).toContain("2 selected");
    await h.click(h.button("Move to Trash…")!);
    const confirm = h.container.querySelector(".od-home-confirm");
    expect(confirm?.textContent).toContain("These 2 files go to the Trash");
    expect(h.sentOf("projects-trash")).toEqual([]);
    await h.click(h.button("Move 2 files to the Trash")!);
    expect(h.sentOf("projects-trash")).toEqual([
      {
        type: "projects-trash",
        paths: [
          "/Documents/agentdesign/Change.opendesign",
          "/Documents/agentdesign/Ciel.opendesign",
        ],
      },
    ]);
  });

  test("selects a range with Shift, and Delete asks before trashing", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Wallet"));
    await h.click(h.card("Ciel"), { shiftKey: true });
    expect(h.cards().filter((card) => card.hasAttribute("data-selected"))).toHaveLength(3);
    await h.key(h.root()!, "Delete");
    expect(h.container.querySelector(".od-home-confirm")?.textContent).toContain(
      "These 3 files go",
    );
    await h.click(h.button("Cancel")!);
    expect(h.container.querySelector(".od-home-confirm")).toBeNull();
    expect(h.sentOf("projects-trash")).toEqual([]);
  });

  test("removes a missing file from the list", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Gone"));
    expect(h.button("Move to Trash…")?.disabled).toBe(true);
    await h.click(h.button("Remove from list")!);
    expect(h.sentOf("projects-forget")).toEqual([
      { type: "projects-forget", paths: ["/elsewhere/Gone.opendesign"] },
    ]);
  });

  test("sends one action on disk at a time, until its outcome arrives", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Ciel"));
    await h.click(h.button("Duplicate")!);
    expect(h.button("Duplicate")?.disabled).toBe(true);
    await h.report(REPORT, "Duplicated Ciel.opendesign as Ciel copy.opendesign.");
    expect(h.button("Duplicate")?.disabled).toBe(false);
  });

  test("New file, Open file and the projects folder go to the main process", async () => {
    const h = home();
    await h.report();
    await h.click(h.button("New file")!);
    await h.click(h.button("Open file")!);
    await h.pick("Place: /Documents/agentdesign", "folder");
    expect(h.sentOf("run-action")).toEqual([
      { type: "run-action", action: "new" },
      { type: "run-action", action: "open" },
    ]);
    expect(h.sentOf("projects-folder")).toHaveLength(1);
  });

  test("a first run says how to start, and how to connect an agent", async () => {
    const h = home();
    await h.report({ folder: "/Documents/agentdesign", home: "/Users/me", projects: [] });
    const text = h.root()?.textContent ?? "";
    expect(text).toContain("No designs yet");
    expect(text).toContain(CONNECT_AGENT);
    expect(h.button("New file")).toBeDefined();
    expect(h.button("Open file")).toBeDefined();
    await h.click(h.button("Connect an agent…")!);
    expect(h.sentOf("run-action")).toEqual([{ type: "run-action", action: "agents" }]);
    // The panel's report has what the dialog shows. Open already, it stays.
    const report = {
      server: { state: "on" as const, url: "http://x", remote: false },
      bridge: "/b.mjs",
      client: "codex" as const,
      agents: [],
      calls: [],
      work: null,
      setup: null,
    };
    h.deliver({ type: "agents", report, focus: true });
    await settle();
    const dialog = () => h.container.querySelector('[role="dialog"]');
    expect(dialog()?.textContent).toContain("codex mcp add");
    h.container.querySelector<HTMLElement>('[role="dialog"] [data-autofocus]')!.click();
    await settle();
    expect(dialog()).toBeNull();
    await h.click(h.button("Connect an agent…")!);
    expect(dialog()).not.toBeNull();
    expect(h.sentOf("run-action")).toHaveLength(1);
  });

  test.each([
    ["/drop/Poster.opendesign", "/drop/Poster.opendesign"],
    ["/drop/Poster.opendesign.zip", "/drop/Poster.opendesign.zip"],
    ["/drop/photo.png", null],
  ])("a file dropped on Home (%s) opens if it is a design or a bundle", async (path, opened) => {
    const h = home({ dropped: path });
    await h.report();
    const event = new h.window.Event("drop", {
      bubbles: true,
      cancelable: true,
    }) as unknown as Event;
    Object.defineProperty(event, "dataTransfer", {
      value: { files: [new h.window.File(["x"], "f")], types: ["Files"] },
    });
    h.root()!.dispatchEvent(event);
    await settle();
    expect(event.defaultPrevented).toBe(true);
    expect(h.sentOf("projects-open").map((message) => message.path)).toEqual(
      opened === null ? [] : [opened],
    );
    if (opened === null) expect(h.root()?.textContent).toContain("Drop an .opendesign file");
  });

  test("the first file, an agent's say, leaves the keys on what does the same (#94)", async () => {
    for (const [pressed, then] of [
      ["New file", "New file"],
      ["Open file", "Open file"],
      ["Connect an agent…", null],
    ] as const) {
      const h = home();
      /* oxlint-disable no-await-in-loop -- one Home after the other */
      await h.report({ ...REPORT, projects: [] });
      const first = [...h.container.querySelectorAll<HTMLElement>(".od-home-first button")];
      first.find((button) => button.textContent === pressed)!.focus();
      await h.report();
      /* oxlint-enable no-await-in-loop */
      expect(h.container.querySelector(".od-home-first")).toBeNull();
      const { activeElement } = h.container.ownerDocument;
      expect(activeElement).toBe(then === null ? h.root() : (h.button(then) ?? null));
    }
    // Elsewhere, the keys stay where they are.
    const h = home();
    await h.report({ ...REPORT, projects: [] });
    const header = h.container.querySelector<HTMLElement>(".od-home-header button")!;
    header.focus();
    await h.report();
    expect(h.container.ownerDocument.activeElement).toBe(header);
  });

  test("Home is an action from a document only", async () => {
    const h = home();
    await settle();
    const available = () => h.sentOf("availability").at(-1)?.available ?? [];
    expect(available()).not.toContain("home");
    h.host.load();
    await settle();
    expect(available()).toContain("home");
  });
});

describe("review of #166", () => {
  test("Enter on a focused button presses it, never opens the selected file", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Ciel"));
    for (const label of ["Duplicate", "Move to Trash…"]) {
      const button = h.button(label)!;
      const event = new h.window.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }) as unknown as Event;
      button.dispatchEvent(event);
      // oxlint-disable-next-line no-await-in-loop -- one button at a time
      await settle();
      expect(event.defaultPrevented).toBe(false);
    }
    expect(h.sentOf("projects-open")).toEqual([]);
  });

  test("Escape on a focused button still cancels the Trash confirmation", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Ciel"));
    const trash = h.button("Move to Trash…")!;
    await h.click(trash);
    expect(h.root()?.querySelector(".od-home-confirm")).not.toBeNull();
    await h.key(trash, "Escape");
    expect(h.root()?.querySelector(".od-home-confirm")).toBeNull();
  });

  test("a list that answers no action keeps the message and the action waiting", async () => {
    const h = home();
    await h.report();
    await h.report(REPORT, "Could not rename Ciel.opendesign: Wallet.opendesign already exists.");
    await h.click(h.card("Ciel"));
    await h.click(h.button("Duplicate")!);
    // A thumbnail rendered meanwhile: a fresh list, no answer.
    await h.report(REPORT, null);
    expect(h.root()?.textContent).toContain("Wallet.opendesign already exists.");
    expect(h.button("Duplicate")?.disabled).toBe(true);
    // The answer, saying nothing: the message goes, Duplicate is back.
    await h.report(REPORT, "");
    expect(h.root()?.querySelector(".od-home-message")).toBeNull();
    expect(h.button("Duplicate")?.disabled).toBe(false);
  });

  test("a drop refused is a message the next answer replaces", async () => {
    const h = home({ dropped: "/drop/photo.png" });
    await h.report();
    const event = new h.window.Event("drop", {
      bubbles: true,
      cancelable: true,
    }) as unknown as Event;
    Object.defineProperty(event, "dataTransfer", {
      value: { files: [new h.window.File(["x"], "f")], types: ["Files"] },
    });
    h.root()!.dispatchEvent(event);
    await settle();
    expect(h.root()?.textContent).toContain("Drop an .opendesign file");
    await h.report(REPORT, "Duplicated Ciel.opendesign as Ciel copy.opendesign.");
    expect(h.root()?.textContent).not.toContain("Drop an .opendesign file");
    expect(h.root()?.textContent).toContain("Duplicated Ciel.opendesign");
  });

  test("several files to the Trash are a plural", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Ciel"));
    await h.click(h.card("Change"), { ctrlKey: true });
    await h.click(h.button("Move to Trash…")!);
    expect(h.root()?.querySelector(".od-home-confirm")?.textContent).toContain(
      "These 2 files go to the Trash, where they can be put back from:",
    );
  });

  test("Home may run over the Library screen, as Close does", async () => {
    const h = home();
    await settle();
    h.host.load();
    await settle();
    h.deliver({ type: "menu", action: "image-library" });
    await settle();
    expect(h.container.querySelector(".od-library")).not.toBeNull();
    const available = () => h.sentOf("availability").at(-1)?.available ?? [];
    expect(available()).toContain("close");
    expect(available()).toContain("home");
  });
});

const bar = (h: ReturnType<typeof home>) =>
  h.container.querySelector<HTMLElement>(".od-selection-bar");
const disabled = (h: ReturnType<typeof home>) =>
  [...(bar(h)?.querySelectorAll("button") ?? [])]
    .filter((button) => button.disabled)
    .map((button) => button.textContent);

/** The bar of what to do with the selection (#194). */
describe("the selection bar", () => {
  test("lets the pointer through while a double click may go on, only where the click was", async () => {
    const h = home();
    await h.report();
    const through = () => bar(h)?.hasAttribute("data-through");
    const press = async (clientX: number, clientY: number, detail: number) => {
      h.card("Ciel").dispatchEvent(
        new h.window.MouseEvent("click", {
          bubbles: true,
          clientX,
          clientY,
          detail,
        }) as unknown as Event,
      );
      await settle();
    };
    const move = async (clientX: number, clientY: number) => {
      h.window.dispatchEvent(
        new h.window.PointerEvent("pointermove", { clientX, clientY }) as never,
      );
      await settle();
    };
    await press(100, 100, 1);
    expect(through()).toBe(true);
    // A hand moves a little between two clicks.
    await move(103, 102);
    expect(through()).toBe(true);
    await move(100, 120);
    expect(through()).toBe(false);
    // Selected with a key: no double click to wait for.
    await h.key(h.root()!, "Escape");
    await press(0, 0, 0);
    expect(through()).toBe(false);
  });

  test("is not there with nothing selected, and adds nothing among the cards", async () => {
    const h = home();
    await h.report();
    expect(bar(h)).toBeNull();
    expect(h.button("Duplicate")).toBeUndefined();
    await h.click(h.card("Ciel"));
    expect(bar(h)?.textContent).toContain("1 selected");
    expect(h.container.querySelector(".od-home-grid")?.contains(bar(h))).toBe(false);
  });

  test("names its actions, all enabled for one file", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Ciel"));
    const names = [...bar(h)!.querySelectorAll("button")].map(
      (button) => button.getAttribute("aria-label") ?? button.textContent,
    );
    expect(names).toEqual([
      "Open",
      "Rename",
      "Duplicate",
      "Show in Folder",
      "Move to Trash…",
      "Clear selection",
    ]);
    expect(disabled(h)).toEqual([]);
  });

  test("with several files, keeps the Trash and what they have missing", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Ciel"));
    await h.click(h.card("Change"), { ctrlKey: true });
    expect(bar(h)?.textContent).toContain("2 selected");
    const single = ["Open", "Rename", "Duplicate", "Show in Folder"];
    expect(disabled(h)).toEqual(single);
    expect(h.button("Remove from list")).toBeUndefined();
    await h.click(h.card("Gone"), { ctrlKey: true });
    expect(h.button("Remove from list")?.disabled).toBe(false);
    // The missing one alone: nothing to trash.
    await h.click(h.card("Gone"));
    expect(disabled(h)).toEqual([...single, "Move to Trash…"]);
  });

  test("Escape clears the selection, from Home or from a button of the bar", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Ciel"));
    await h.key(h.card("Ciel"), "Escape");
    expect(bar(h)).toBeNull();
    expect(h.cards().some((card) => card.hasAttribute("data-selected"))).toBe(false);
    await h.click(h.card("Ciel"));
    const button = h.button("Duplicate")!;
    button.focus();
    await h.key(button, "Escape");
    expect(bar(h)).toBeNull();
    // The button went with the bar: Home has the keys, not the page.
    expect(h.container.ownerDocument.activeElement).toBe(h.root()!);
  });

  test("its last button clears the selection, and the confirmation asked for", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Ciel"));
    await h.click(h.button("Move to Trash…")!);
    const clear = bar(h)!.querySelector<HTMLElement>('[aria-label="Clear selection"]')!;
    clear.focus();
    await h.click(clear);
    expect(bar(h)).toBeNull();
    expect(h.container.querySelector(".od-home-confirm")).toBeNull();
    expect(h.container.ownerDocument.activeElement).toBe(h.root()!);
    expect(h.sentOf("projects-trash")).toEqual([]);
  });
});

describe("Home's toolbar and cards (#194)", () => {
  test("Search Files goes to the field, its text selected, on Home with files only", async () => {
    const h = home();
    const available = () => h.sentOf("availability").at(-1)?.available ?? [];
    await h.report({ ...REPORT, projects: [] });
    expect(available()).not.toContain("search-files");
    await h.report();
    expect(available()).toContain("search-files");
    const search = h.container.querySelector<HTMLInputElement>(".od-home-search input")!;
    expect(h.container.querySelector(".od-home-search")?.textContent).toBe("Ctrl+F");
    search.value = "wal";
    h.deliver({ type: "menu", action: "search-files" });
    expect(h.container.ownerDocument.activeElement).toBe(search);
    expect([search.selectionStart, search.selectionEnd]).toEqual([0, 3]);
    h.host.load();
    await settle();
    expect(available()).not.toContain("search-files");
  });

  test("Search Files may run as soon as a list has files, whatever came just before it", async () => {
    const h = home();
    await h.report({ ...REPORT, projects: [] });
    // Another message of the same turn already has what may run looked at again.
    h.deliver({ type: "notice", message: null });
    h.deliver({ type: "projects", report: REPORT, message: null });
    await settle();
    const available = () => h.sentOf("availability").at(-1)?.available ?? [];
    expect(available()).toContain("search-files");
  });

  test("the projects folder can be changed with no file yet", async () => {
    const h = home();
    await h.report({ ...REPORT, projects: [] });
    expect(h.container.querySelector(".od-home-search")).toBeNull();
    expect(h.container.querySelector(".od-home-files")).toBeNull();
    await h.pick("Place: /Documents/agentdesign", "folder");
    expect(h.sentOf("projects-folder")).toHaveLength(1);
  });

  test("the … of a card does what the selection bar does, to that file alone", async () => {
    const h = home();
    await h.report();
    const menu = "Actions for Wallet";
    const { path } = REPORT.projects[0]!;
    await h.pick(menu, "open");
    expect(h.sentOf("projects-open")).toEqual([{ type: "projects-open", path }]);
    await h.pick(menu, "reveal");
    expect(h.sentOf("projects-reveal")).toEqual([{ type: "projects-reveal", path }]);
    // Neither the button nor what it opens selects the card.
    expect(h.container.querySelector(".od-home-card[data-selected]")).toBeNull();
    expect(h.container.querySelector(".od-selection-bar")).toBeNull();

    await h.pick(menu, "rename");
    const field = h.card("Wallet").querySelector("input")!;
    expect(h.container.ownerDocument.activeElement).toBe(field);
    await h.key(field, "Escape");

    // The Trash asks first, about this file, which shows as selected.
    await h.click(h.card("Ciel"));
    await h.pick(menu, "trash");
    expect(h.sentOf("projects-trash")).toEqual([]);
    expect(h.card("Wallet").hasAttribute("data-selected")).toBe(true);
    expect(h.card("Ciel").hasAttribute("data-selected")).toBe(false);
    await h.click(h.button("Move 1 file to the Trash")!);
    expect(h.sentOf("projects-trash")).toEqual([{ type: "projects-trash", paths: [path] }]);
    await h.report(REPORT, "Moved.");

    await h.pick(menu, "duplicate");
    expect(h.sentOf("projects-duplicate")).toEqual([{ type: "projects-duplicate", path }]);
    // One action at a time: the next ones wait for its answer.
    await h.pick(menu, "duplicate");
    expect(h.sentOf("projects-duplicate")).toHaveLength(1);
    await h.report(REPORT, "Duplicated.");

    await h.key(h.container.querySelector<HTMLElement>(".od-options")!, "Escape");
    await h.click(h.container.querySelector<HTMLElement>('[aria-label="Actions for Gone"]')!);
    expect(
      [...h.container.querySelectorAll(".od-option")].map((one) => one.textContent?.trim()),
    ).toEqual(["Remove from list"]);
  });

  test("a card without a thumbnail says why, when it is known", async () => {
    const h = home();
    await h.report({
      ...REPORT,
      projects: [
        project("Empty", { empty: true }),
        project("Waiting"),
        project("Gone", { modified: null, pages: null, missing: true }),
      ],
    });
    const says = (name: string) => h.card(name).querySelector(".od-home-thumb")?.textContent;
    expect(says("Empty")).toBe("Empty page");
    expect(says("Waiting")).toBe("No preview");
    expect(says("Gone")).toBe("Missing");
  });
});

describe("helpers", () => {
  test("timeAgo counts minutes, hours and days, then gives the date", () => {
    const at = (ms: number) => new Date(NOW - ms).toISOString();
    expect(timeAgo(at(10_000), NOW)).toBe("just now");
    expect(timeAgo(at(60_000), NOW)).toBe("1 min ago");
    expect(timeAgo(at(17 * HOUR), NOW)).toBe("17 h ago");
    expect(timeAgo(at(24 * HOUR), NOW)).toBe("yesterday");
    expect(timeAgo(at(9 * 24 * HOUR), NOW)).toBe("9 days ago");
    expect(timeAgo("2026-01-02T00:00:00.000Z", NOW)).toBe("on 2026-01-02");
  });

  test("has the keys again once the Agents panel that had them closes (#172)", async () => {
    const h = home();
    await h.report();
    const panel = {
      server: { state: "on", url: "http://127.0.0.1:1/mcp", remote: false },
      bridge: "/mcp.mjs",
      client: "codex",
      agents: [],
      calls: [],
      work: null,
      setup: null,
    } as const satisfies AgentsReport;
    const focused = () => h.container.ownerDocument.activeElement;
    h.deliver({ type: "agents", report: panel, focus: true });
    expect(focused()?.className).toBe("od-agents");
    h.deliver({ type: "agents", report: null, focus: false });
    expect(focused()).toBe(h.root());
    // The keys were elsewhere: they stay there.
    const search = h.container.querySelector<HTMLInputElement>(".od-home-search input")!;
    h.deliver({ type: "agents", report: panel, focus: false });
    search.focus();
    h.deliver({ type: "agents", report: null, focus: false });
    expect(focused()).toBe(search);
  });

  test("timeAgo says yesterday of the day before only, whatever the hour", () => {
    // Built in the local time zone, which is the one a person reads.
    const now = new Date(2026, 11, 14, 22).getTime();
    expect(timeAgo(new Date(2026, 11, 13, 1).toISOString(), now)).toBe("yesterday");
    // 47 hours before, two days back.
    expect(timeAgo(new Date(2026, 11, 12, 23).toISOString(), now)).toBe("2 days ago");
  });

  test.each([
    ["/Users/me/Documents/agentdesign", "/Users/me", "Documents / agentdesign"],
    ["C:\\Users\\me\\Documents", "C:\\Users\\me", "Documents"],
    ["/Users/me", "/Users/me", "~"],
    // Another person's folder, and a home that is the disk's root.
    ["/Users/melanie/designs", "/Users/me", "/Users/melanie/designs"],
    ["/designs", "/", "/designs"],
  ])("folderLabel of %s at home in %s is %s", (path, from, short) => {
    expect(folderLabel(path, from)).toBe(short);
  });

  test("shownProjects sorts names as people read them", () => {
    const list = [project("File 10"), project("file 2"), project("File 1")];
    expect(shownProjects(list, "name", "").map((p) => p.name)).toEqual([
      "File 1",
      "file 2",
      "File 10",
    ]);
  });
});

const placeMenu = (h: ReturnType<typeof home>) =>
  [...h.container.querySelectorAll<HTMLElement>(".od-option, .od-option-group")].map(
    (each) => each.textContent,
  );

const placeLine = (h: ReturnType<typeof home>) =>
  h.container.querySelector<HTMLElement>(".od-home-place")!;

describe("the place of the window", () => {
  const SERVER = "https://design.example.com";

  test("its menu lists this machine and the projects of each server, and goes there", async () => {
    const h = home();
    await h.report();
    h.deliver({ type: "places", report: placesOf({ servers: [SHOP] }) });
    await settle();
    await h.click(placeLine(h));
    expect(placeMenu(h)).toEqual([
      "This computer",
      "Change the projects folder…",
      "design.example.com",
      "Shop",
      "BankView only",
      "Server settings",
    ]);
    await h.key(h.container.querySelector<HTMLElement>(".od-options")!, "End");
    await h.key(h.container.querySelector<HTMLElement>(".od-options")!, "Enter");
    expect(h.sentOf("run-action").at(-1)).toEqual({ type: "run-action", action: "settings" });
    await h.pick("Place: /Documents/agentdesign", `${SERVER}/projects/5a0b`);
    expect(h.sentOf("place-open")).toEqual([
      { type: "place-open", place: { origin: SERVER, project: "5a0b" } },
    ]);
  });

  test("on a server, Home is its project's: nothing is left of the files of this machine", async () => {
    const h = home();
    await h.report();
    await h.click(h.card("Wallet"));
    h.deliver({ type: "places", report: placesOf({ here: "5a0b", servers: [SHOP] }) });
    await settle();
    expect(h.cards().length).toBe(0);
    expect(h.root()?.textContent).toContain("Reading your projects…");
    expect(h.container.querySelector("h1")?.textContent).toBe("Shop");
    h.deliver({ type: "account", account: { name: "Ann", project: "Shop", writes: true } });
    await h.report();
    expect(h.root()?.textContent).toContain("Signed in as Ann");
    expect(h.container.querySelector(".od-selection-bar")).toBeNull();
    // No file of a server is moved or opened from this disk.
    expect(h.button("Open file")).toBeUndefined();
    await h.click(placeLine(h));
    expect(placeMenu(h)).not.toContain("Change the projects folder…");
    expect(
      h.container.querySelector('.od-option[aria-selected="true"]')?.getAttribute("data-value"),
    ).toBe(`${SERVER}/projects/5a0b`);
    await h.click(h.container.querySelector<HTMLElement>('.od-option[data-value="this"]')!);
    expect(h.sentOf("place-open")).toEqual([{ type: "place-open", place: null }]);

    h.deliver({ type: "account", account: null });
    h.deliver({ type: "places", report: placesOf({ servers: [SHOP] }) });
    await h.report();
    expect(h.container.querySelector("h1")?.textContent).toBe("Projects");
    expect(h.button("Open file")).toBeDefined();
  });

  test("a server that is away is said in place of the cards, with this machine to work on", async () => {
    const h = home();
    const since = "2026-12-29T14:32:00.000Z";
    const away = {
      step: "network",
      since,
      message: "It does not answer. It is asked again.",
    } as const;
    h.deliver({ type: "places", report: placesOf({ here: "5a0b", servers: [SHOP], away }) });
    await settle();
    const text = () => h.root()?.textContent ?? "";
    expect(text()).toContain("The server does not answer");
    expect(text()).toContain("design.example.com is tried again automatically.");
    expect(text()).toContain(`Since ${timeAt(Date.parse(since))}`);
    expect(text()).not.toContain("Reading your projects…");
    await h.click(h.button("Try now")!);
    expect(h.sentOf("server-look")).toEqual([
      { type: "server-look", origin: "https://design.example.com" },
    ]);
    await h.click(h.button("Work on this computer")!);
    expect(h.sentOf("place-open")).toEqual([{ type: "place-open", place: null }]);
    // Paused, it is no outage: nothing says that it does not answer, nor that it is asked.
    const paused = { ...SHOP, link: { ...SHOP.link, paused: since } };
    h.deliver({ type: "places", report: placesOf({ here: "5a0b", servers: [paused], away }) });
    await settle();
    expect(text()).toContain("Reconnecting is paused");
    expect(text()).not.toContain("does not answer");
    expect(text()).not.toContain("automatically");
    await h.click(h.button("Resume")!);
    expect(h.sentOf("server-look")).toHaveLength(2);
    h.deliver({
      type: "places",
      report: placesOf({
        here: "5a0b",
        servers: [SHOP],
        away: { step: "server", since, message: "The server cannot be used: update it." },
      }),
    });
    await settle();
    expect(text()).toContain("The server cannot be used: update it.");
    h.deliver({
      type: "places",
      report: placesOf({
        here: "5a0b",
        servers: [SHOP],
        away: { step: "edge", since, message: "Something asks for its own sign-in." },
      }),
    });
    await settle();
    expect(text()).toContain("Another sign-in page is in front of the server");
    expect(text()).toContain("Something asks for its own sign-in.");
    await h.click(h.button("Try now")!);
    expect(h.sentOf("server-look")).toHaveLength(3);
    h.deliver({ type: "places", report: placesOf({ here: "5a0b", servers: [SHOP] }) });
    await h.report();
    expect(h.cards()).toHaveLength(4);
  });
});
