import { describe, expect, test } from "bun:test";
import {
  type BridgeApi,
  type MainMessage,
  type RendererMessage,
  type TabEntry,
  type TabSource,
  type TabsReport,
} from "@opendesign/core";
import { startRenderer } from "../src/app.ts";
import { sourceNames, withMoved } from "../src/tabs.tsx";
import { page, settle } from "./helpers.ts";
import { localHost } from "./local-host.ts";

const tab = (id: number, name: string, partial: Partial<TabEntry> = {}): TabEntry => ({
  id,
  name,
  path: `/p/${name}.opendesign`,
  source: null,
  unsaved: false,
  agents: [],
  ...partial,
});
const SHOP: TabSource = {
  origin: "https://design.example.com",
  project: "5a0b",
  name: "Shop",
};
const TABS = [tab(1, "a"), tab(2, "b"), tab(3, "c")];
const ids = (id: number, index: number) => withMoved(TABS, id, index).map((item) => item.id);

/** Where a tab says its design is. */
const said = (one: Element) => ({
  shown: one.querySelector(".od-tab-source")?.textContent,
  name: one.querySelector(".od-tab-name")!.getAttribute("aria-label"),
  close: one.querySelector(".od-tab-close")!.getAttribute("aria-label"),
  title: (one as HTMLElement).title,
});

/** What the bar shows of designs of these projects. */
const shortNames = (...sources: TabSource[]) =>
  [
    ...sourceNames(
      sources.map((source, index) => tab(index + 1, `d${index}`, { source })),
      "mac",
    ).values(),
  ].map(({ short }) => short);

/** A page of the window on a fake bridge: the window's own, or a document's. */
function opened(kind: "window" | "document" = "window") {
  const { window, container } = page();
  const sent: RendererMessage[] = [];
  let listener: ((message: unknown) => void) | undefined;
  const bridge: BridgeApi = {
    send: (message) => sent.push(structuredClone(message)),
    onMessage: (callback) => {
      listener = callback;
    },
  };
  let listed = 0;
  const fonts = {
    list: async () => {
      listed++;
      return { ok: true as const, faces: [] };
    },
    set: { add: () => undefined },
    make: () => ({}) as FontFace,
  };
  const renderer = startRenderer({ bridge, container, page: kind, now: () => 0, fonts });
  const deliver = (message: MainMessage) => listener?.(message);
  const report = async (partial: Partial<TabsReport> = {}) => {
    deliver({
      type: "tabs",
      report: { tabs: TABS, active: 2, makes: { source: null }, windowButtons: false, ...partial },
    });
    await settle();
  };
  const entries = () => [...container.querySelectorAll<HTMLElement>("[data-tab]")];
  const entry = (name: string) =>
    entries().find((item) => item.querySelector(".od-tab-label")?.textContent === name)!;
  const order = () => entries().map((item) => item.querySelector(".od-tab-label")?.textContent);
  const pointer = async (
    target: Element,
    type: string,
    init: { clientX?: number; button?: number; buttons?: number } = {},
  ) => {
    target.dispatchEvent(
      new window.PointerEvent(type, {
        bubbles: true,
        pointerId: 1,
        buttons: type === "pointerup" ? 0 : 1,
        ...init,
      }) as never,
    );
    await settle();
  };
  const mouse = async (target: Element, type: string, button = 0) => {
    target.dispatchEvent(new window.MouseEvent(type, { bubbles: true, button }) as never);
    await settle();
  };
  /** What was asked of the tabs so far. */
  const asked = () => sent.filter((message) => message.type.startsWith("tab-"));
  const home = () => container.querySelector<HTMLElement>(".od-empty")?.hidden === false;
  return {
    window,
    container,
    sent,
    deliver,
    report,
    renderer,
    entry,
    order,
    pointer,
    mouse,
    asked,
    home,
    listed: () => listed,
  };
}

describe("the tab bar", () => {
  test("Home first, then the tabs in order, the one shown marked", async () => {
    const t = opened();
    await settle();
    const homeTab = t.container.querySelector<HTMLElement>(".od-tab-home")!;
    expect(homeTab.dataset.active).toBe("true");
    expect(t.order()).toEqual([]);
    await t.report();
    expect(t.order()).toEqual(["a", "b", "c"]);
    expect(homeTab.dataset.active).toBe("false");
    expect(t.entry("b").dataset.active).toBe("true");
    expect(t.entry("b").querySelector("[aria-current=page]")).not.toBe(null);
    expect(t.entry("a").dataset.active).toBe("false");
    expect(t.entry("a").title).toBe("/p/a.opendesign");
  });

  test("where a design is shows after its name, and is said with it", async () => {
    const t = opened();
    await t.report({
      tabs: [tab(1, "card"), tab(2, "card", { source: SHOP }), tab(3, "other")],
    });
    const [mine, shop, other] = [...t.container.querySelectorAll<HTMLElement>("[data-tab]")];
    // Alone of its name, a design of this machine would say nothing: as `other`.
    expect(said(mine!)).toEqual({
      shown: "This computer",
      name: "card, This computer",
      close: "Close card, This computer",
      title: "/p/card.opendesign",
    });
    expect(said(shop!)).toEqual({
      shown: "Shop",
      name: "card, Shop, on design.example.com",
      close: "Close card, Shop, on design.example.com",
      title: "card, Shop, on design.example.com",
    });
    expect(said(other!)).toMatchObject({ shown: undefined, name: null, close: "Close other" });
  });

  test("two projects of one name are told apart, on two servers or on one", () => {
    const elsewhere = { ...SHOP, origin: "https://studio.example.net" };
    expect(shortNames(SHOP, SHOP)).toEqual(["Shop", "Shop"]);
    expect(shortNames(SHOP, { ...SHOP, project: "7c1d", name: "Bank" })).toEqual(["Shop", "Bank"]);
    // The project may even have one ID there.
    expect(shortNames(SHOP, elsewhere)).toEqual([
      "Shop, design.example.com",
      "Shop, studio.example.net",
    ]);
    expect(shortNames(SHOP, { ...SHOP, project: "7c1d" })).toEqual(["Shop (5a0b)", "Shop (7c1d)"]);
  });

  test("New says where it makes a file, and is not there where one only views", async () => {
    const t = opened();
    const make = () => t.container.querySelector<HTMLElement>(".od-tab-new");
    await t.report();
    expect(make()?.getAttribute("aria-label")).toBe("New file");
    await t.report({ makes: { source: SHOP } });
    expect(make()?.getAttribute("aria-label")).toBe("New file in Shop");
    await t.report({ makes: null });
    expect(make()).toBeNull();
  });

  test("a dot while a change is not saved, a mark naming the agents at work", async () => {
    const t = opened();
    await t.report({
      tabs: [
        tab(1, "a", { unsaved: true }),
        tab(2, "b", { agents: ["claude"] }),
        tab(3, "c", { agents: ["claude", "codex"] }),
      ],
    });
    const marks = (name: string) =>
      [...t.entry(name).querySelectorAll("[role=img]")].map((mark) =>
        mark.getAttribute("aria-label"),
      );
    expect(marks("a")).toEqual(["Not saved yet"]);
    expect(marks("b")).toEqual(["claude works here"]);
    expect(marks("c")).toEqual(["claude, codex work here"]);
    await t.report();
    expect(marks("a")).toEqual([]);
  });

  test("a click shows a tab or Home, × and the middle button close", async () => {
    const t = opened();
    await t.report();
    t.entry("c").querySelector<HTMLElement>(".od-tab-name")!.click();
    t.container.querySelector<HTMLElement>(".od-tab-home")!.click();
    t.entry("a").querySelector<HTMLElement>(".od-tab-close")!.click();
    await t.mouse(t.entry("b"), "auxclick", 1);
    // The right button closes nothing.
    await t.mouse(t.entry("b"), "auxclick", 2);
    expect(t.asked()).toEqual([
      { type: "tab-activate", id: 3 },
      { type: "tab-activate", id: null },
      { type: "tab-close", id: 1 },
      { type: "tab-close", id: 2 },
    ]);
  });

  test("a drag shows where the tab goes, drops it there, and picks none", async () => {
    const t = opened();
    await t.report();
    for (const [i, name] of ["a", "b", "c"].entries()) {
      t.entry(name).getBoundingClientRect = () =>
        new t.window.DOMRect(i * 100, 0, 100, 28) as never;
    }
    const c = t.entry("c");
    const name = c.querySelector<HTMLElement>(".od-tab-name")!;
    await t.pointer(name, "pointerdown", { clientX: 250 });
    // A hand that shakes is no drag.
    await t.pointer(name, "pointermove", { clientX: 248 });
    expect(c.dataset.dragging).toBeUndefined();
    await t.pointer(name, "pointermove", { clientX: 120 });
    expect(t.entry("c").dataset.dragging).toBe("");
    expect(t.order()).toEqual(["a", "c", "b"]);
    await t.pointer(name, "pointermove", { clientX: 10 });
    expect(t.order()).toEqual(["c", "a", "b"]);
    expect(t.asked()).toEqual([]);
    await t.pointer(name, "pointerup", { clientX: 10 });
    name.click();
    expect(t.asked()).toEqual([{ type: "tab-move", id: 3, index: 0 }]);
    // The next click does.
    await t.report({ tabs: [TABS[2]!, TABS[0]!, TABS[1]!] });
    const again = t.entry("c").querySelector<HTMLElement>(".od-tab-name")!;
    await t.pointer(again, "pointerdown", { clientX: 10 });
    await t.pointer(again, "pointerup", { clientX: 10 });
    again.click();
    expect(t.asked().at(-1)).toEqual({ type: "tab-activate", id: 3 });
  });

  test("a drag cancelled, or of a tab closed meanwhile, moves nothing", async () => {
    const t = opened();
    await t.report();
    for (const [i, name] of ["a", "b", "c"].entries()) {
      t.entry(name).getBoundingClientRect = () =>
        new t.window.DOMRect(i * 100, 0, 100, 28) as never;
    }
    const list = t.container.querySelector(".od-tabs-list")!;
    await t.pointer(t.entry("c"), "pointerdown", { clientX: 250 });
    await t.pointer(list, "pointermove", { clientX: 10 });
    await t.pointer(list, "pointercancel");
    expect(t.order()).toEqual(["a", "b", "c"]);
    await t.pointer(t.entry("c"), "pointerdown", { clientX: 250 });
    await t.pointer(list, "pointermove", { clientX: 10 });
    await t.report({ tabs: TABS.slice(0, 2) });
    await t.pointer(list, "pointerup", { clientX: 10 });
    expect(t.order()).toEqual(["a", "b"]);
    expect(t.asked()).toEqual([]);
  });

  test("a press released off the bar leaves no drag behind for the next hover", async () => {
    const t = opened();
    await t.report();
    const list = t.container.querySelector<HTMLElement>(".od-tabs-list")!;
    const captured: number[] = [];
    list.setPointerCapture = (id) => void captured.push(id);
    // Down, then straight down into the document, where the button is let go: the bar sees none.
    await t.pointer(t.entry("c"), "pointerdown", { clientX: 250 });
    await t.pointer(list, "pointermove", { clientX: 10, buttons: 0 });
    expect(t.order()).toEqual(["a", "b", "c"]);
    expect(captured).toEqual([]);
    // It is over for good, a button pressed elsewhere included.
    await t.pointer(list, "pointermove", { clientX: 10 });
    expect(t.container.querySelector("[data-dragging]")).toBe(null);
    // A capture the browser takes back ends a drag as well.
    await t.pointer(t.entry("c"), "pointerdown", { clientX: 250 });
    await t.pointer(list, "pointermove", { clientX: 10 });
    expect(captured).toEqual([1]);
    await t.pointer(list, "lostpointercapture");
    expect(t.container.querySelector("[data-dragging]")).toBe(null);
    expect(t.asked()).toEqual([]);
  });

  test("the + button asks for a new file, as New does", async () => {
    const t = opened();
    await t.report();
    t.container.querySelector<HTMLElement>(".od-tab-new")!.click();
    expect(t.sent).toContainEqual({ type: "run-action", action: "new" });
  });

  test("a double click asks for the field, which opens once the main process says", async () => {
    const t = opened();
    await t.report();
    const field = () => t.container.querySelector<HTMLInputElement>(".od-tabs input");
    await t.mouse(t.entry("b").querySelector(".od-tab-name")!, "dblclick");
    expect(t.asked()).toEqual([{ type: "tab-edit", id: 2 }]);
    expect(field()).toBe(null);
    const edit = async () => {
      t.deliver({ type: "tab-name", id: 2 });
      await settle();
      return field()!;
    };
    const press = async (input: HTMLInputElement, key: string) => {
      input.dispatchEvent(new t.window.KeyboardEvent("keydown", { key, bubbles: true }) as never);
      await settle();
    };
    const last = () => t.asked().at(-1);

    let input = await edit();
    expect([input.value, t.container.ownerDocument.activeElement]).toEqual(["b", input]);
    input.value = "Landing";
    // Another report meanwhile (a save) leaves what is typed; the middle button pastes there.
    await t.report({ tabs: [TABS[0]!, tab(2, "b", { unsaved: true }), TABS[2]!] });
    const pressed = new t.window.MouseEvent("mousedown", {
      button: 1,
      bubbles: true,
      cancelable: true,
    });
    input.dispatchEvent(pressed as never);
    expect(pressed.defaultPrevented).toBe(false);
    await t.mouse(input, "auxclick", 1);
    expect([field(), input.value]).toEqual([input, "Landing"]);
    await press(input, "Enter");
    expect(field()).toBe(null);
    expect(t.asked().slice(1)).toEqual([{ type: "tab-rename", id: 2, name: "Landing" }]);

    // Escape, and a name left as it was, answer too: the main process gives the keys back.
    input = await edit();
    input.value = "Other";
    await press(input, "Escape");
    expect(last()).toEqual({ type: "tab-rename", id: 2, name: null });
    await press(await edit(), "Enter");
    expect(t.asked()).toHaveLength(4);
    expect(last()).toEqual({ type: "tab-rename", id: 2, name: null });

    // Leaving the field renames.
    input = await edit();
    input.value = "Left";
    input.blur();
    await settle();
    expect(last()).toEqual({ type: "tab-rename", id: 2, name: "Left" });

    // Rename asked for another tab: leaving this one's field renames too.
    input = await edit();
    input.value = "Left again";
    t.deliver({ type: "tab-name", id: 1 });
    await settle();
    expect([last(), field()?.value]).toEqual([
      { type: "tab-rename", id: 2, name: "Left again" },
      "a",
    ]);

    // Closed under the field: it goes with its tab, and does not come back with another.
    await edit();
    await t.report({ tabs: [TABS[0]!, TABS[2]!], active: 1 });
    expect(field()).toBe(null);
    // Seven with the answer of tab 1's field, left as it was.
    expect(t.asked()).toHaveLength(7);
  });

  test("a message taken back goes, unless another shows since", async () => {
    const t = opened("document");
    const status = t.container.querySelector<HTMLElement>(".od-status")!;
    t.deliver({ type: "status", message: "Could not rename it." });
    t.deliver({ type: "status-gone", message: "Could not rename it." });
    expect(status.hidden).toBe(true);
    t.deliver({ type: "status", message: "Repeat the action to discard them." });
    t.deliver({ type: "status-gone", message: "Could not rename it." });
    expect([status.hidden, status.textContent]).toEqual([
      false,
      "Repeat the action to discard them.",
    ]);
  });

  test("withMoved keeps the others in order", () => {
    expect(ids(1, 2)).toEqual([2, 3, 1]);
    expect(ids(2, 1)).toEqual([1, 2, 3]);
    expect(ids(9, 0)).toEqual([1, 2, 3]);
  });
});

describe("the window's page and a document's", () => {
  test("what the main process allows is told back at once: a tab opened has its keys", async () => {
    for (const kind of ["window", "document"] as const) {
      const t = opened(kind);
      const available = () =>
        t.sent.findLast((message) => message.type === "availability")?.available ?? [];
      t.deliver({ type: "unavailable", actions: ["next-tab", "tab-2"] });
      // oxlint-disable-next-line no-await-in-loop -- one page after the other
      await settle();
      expect(available()).not.toContain("tab-2");
      t.deliver({ type: "unavailable", actions: [] });
      // oxlint-disable-next-line no-await-in-loop -- one page after the other
      await settle();
      expect(available()).toContain("tab-2");
      expect(available()).toContain("next-tab");
    }
  });

  test("Home hides behind a tab; what it said is gone on the way back", async () => {
    const t = opened();
    const status = () => t.container.querySelector<HTMLElement>(".od-status")!;
    expect(t.home()).toBe(true);
    t.deliver({ type: "status", message: "Could not open a.opendesign" });
    // A report with Home still shown keeps it.
    await t.report({ active: null });
    expect(t.home()).toBe(true);
    expect(status().hidden).toBe(false);
    await t.report();
    expect(t.home()).toBe(false);
    await t.report({ active: null });
    expect(t.home()).toBe(true);
    expect(status().hidden).toBe(true);
  });

  test("a document's page has no bar, no Home, and leaves the installed fonts to the window's", async () => {
    const t = opened("document");
    await settle();
    expect(t.container.querySelector(".od-tabs")).toBe(null);
    expect(t.home()).toBe(false);
    expect(t.listed()).toBe(0);
    expect(t.sent.some((message) => message.type === "projects-read")).toBe(false);
    localHost(() => t.renderer, { now: () => 0 }).load();
    t.renderer.leave();
    expect(t.home()).toBe(false);
    const own = opened();
    await settle();
    expect(own.listed()).toBe(1);
  });
});
