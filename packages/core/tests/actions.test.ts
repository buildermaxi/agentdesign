import { describe, expect, test } from "bun:test";
import {
  ACTIONS,
  type ActionDefinition,
  acceleratorOf,
  actionForKey,
  filterActions,
  handledByMenu,
  matchesShortcut,
  menuShownOn,
  type Platform,
  shortcutClashes,
  shortcutLabel,
} from "../src/index.ts";

const PLATFORMS: readonly Platform[] = ["mac", "other"];
const actions: readonly ActionDefinition[] = ACTIONS;

const byId = (id: string) => actions.find((action) => action.id === id) as ActionDefinition;
const ids = (query: string) => filterActions(actions, query).map((action) => action.id);

const press = (
  key: string,
  modifiers: Partial<Record<"ctrl" | "meta" | "shift" | "alt", true>>,
) => ({
  key,
  ctrlKey: modifiers.ctrl === true,
  metaKey: modifiers.meta === true,
  shiftKey: modifiers.shift === true,
  altKey: modifiers.alt === true,
});

describe("the registry", () => {
  test("no two actions share a shortcut on a platform where both can fire", () => {
    expect(shortcutClashes(actions)).toEqual([]);
  });

  test("a shared shortcut is caught, per platform and only in overlapping scopes", () => {
    const zoom = actions.find((action) => action.id === "zoom-in") as ActionDefinition;
    const twin: ActionDefinition = { ...zoom, id: "twin", title: "Twin" };
    expect(shortcutClashes([zoom, twin])).toEqual([
      { platform: "mac", shortcut: { key: "=", mod: true }, actions: ["zoom-in", "twin"] },
      { platform: "other", shortcut: { key: "=", mod: true }, actions: ["zoom-in", "twin"] },
    ]);
    const macOnly: ActionDefinition = {
      ...twin,
      shortcuts: { mac: [{ key: "=", mod: true }], other: [{ key: "+", mod: true }] },
    };
    expect(shortcutClashes([zoom, macOnly]).map((clash) => clash.platform)).toEqual(["mac"]);
    // Enter on the canvas and in a text never fire together.
    const enter = actions.filter(
      (action) => action.id === "edit-text" || action.id === "line-break",
    );
    expect(enter).toHaveLength(2);
    expect(shortcutClashes(enter)).toEqual([]);
    expect(
      shortcutClashes([enter[0] as ActionDefinition, { ...twin, shortcuts: enter[0]!.shortcuts }]),
    ).toHaveLength(2);
  });

  test("a gesture key fires whatever modifiers are held, and clashes with the same key alone", () => {
    expect(actionForKey(press("Escape", { shift: true }), "other", actions)?.id).toBe(
      "select-parent",
    );
    expect(actionForKey(press(" ", { alt: true }), "mac", actions)?.id).toBe("pan");
    const pan = byId("pan");
    const twin: ActionDefinition = {
      ...byId("zoom-in"),
      id: "twin",
      shortcuts: { mac: [{ key: "Space", mod: true }], other: [] },
    };
    expect(shortcutClashes([pan, twin])).toEqual([
      { platform: "mac", shortcut: { key: "Space", mod: true }, actions: ["pan", "twin"] },
    ]);
  });

  test("IDs and titles are unique", () => {
    expect(new Set(actions.map((action) => action.id)).size).toBe(actions.length);
    expect(new Set(actions.map((action) => action.title)).size).toBe(actions.length);
  });

  test("a key that types or moves in a text never fires while one is edited", () => {
    // Typing would run it: such a key is the canvas's only. Alt and an arrow is one on a Mac alone.
    for (const action of actions) {
      for (const platform of PLATFORMS) {
        for (const shortcut of action.shortcuts[platform]) {
          const isFree =
            platform === "other" && shortcut.alt === true && shortcut.key.startsWith("Arrow");
          if (shortcut.mod !== true && !isFree)
            expect([action.id, action.scope]).not.toEqual([action.id, "global"]);
        }
      }
    }
  });

  test("a menu item's role has its one shortcut, run by the menu; Quit on a Mac by the app menu", () => {
    for (const action of actions.filter((entry) => entry.kind === "role")) {
      expect(action.role).toBeDefined();
      for (const platform of PLATFORMS) {
        expect(action.shortcuts[platform].length).toBeLessThanOrEqual(1);
        if (action.id === "quit" && platform === "mac") continue;
        expect(menuShownOn(action, platform)).toBe(true);
      }
    }
  });

  test("only runnable actions and roles have menu items", () => {
    for (const action of actions) {
      if (action.menu !== undefined) expect(["main", "renderer", "role"]).toContain(action.kind);
    }
  });
});

describe("shortcuts", () => {
  test("Back and Forward are ⌘[ and ⌘] on a Mac, and Alt with an arrow elsewhere", () => {
    const labels = (platform: Platform) =>
      ["back", "forward"].map((id) => shortcutLabel(byId(id).shortcuts[platform][0]!, platform));
    expect(labels("mac")).toEqual(["⌘[", "⌘]"]);
    expect(labels("other")).toEqual(["Alt+←", "Alt+→"]);
    expect(acceleratorOf(byId("back").shortcuts.other[0]!)).toBe("Alt+Left");
    expect(actionForKey(press("ArrowLeft", { alt: true }), "other", actions)?.id).toBe("back");
    // The word before, in a text.
    expect(actionForKey(press("ArrowLeft", { alt: true }), "mac", actions)).toBeUndefined();
    expect(actionForKey(press("ArrowLeft", {}), "other", actions)?.id).toBe("nudge");
  });

  test("the platform modifier is ⌘ on a Mac and Ctrl elsewhere, never both", () => {
    const shortcut = { key: "D", mod: true } as const;
    expect(matchesShortcut(press("d", { meta: true }), shortcut, "mac")).toBe(true);
    expect(matchesShortcut(press("d", { ctrl: true }), shortcut, "mac")).toBe(false);
    expect(matchesShortcut(press("d", { ctrl: true }), shortcut, "other")).toBe(true);
    expect(matchesShortcut(press("d", { meta: true }), shortcut, "other")).toBe(false);
    expect(matchesShortcut(press("d", { ctrl: true, meta: true }), shortcut, "other")).toBe(false);
    expect(matchesShortcut(press("D", { ctrl: true, shift: true }), shortcut, "other")).toBe(false);
    expect(matchesShortcut(press("d", {}), shortcut, "other")).toBe(false);
  });

  test("the space bar is Space; letters ignore case", () => {
    expect(matchesShortcut(press(" ", {}), { key: "Space" }, "other")).toBe(true);
    expect(matchesShortcut(press("T", {}), { key: "T" }, "mac")).toBe(true);
    expect(matchesShortcut(press("t", {}), { key: "T" }, "mac")).toBe(true);
  });

  test("a key finds its action; the menu's own accelerators can be left out", () => {
    expect(actionForKey(press("Backspace", {}), "mac", actions)?.id).toBe("delete");
    expect(actionForKey(press("ArrowUp", { shift: true }), "other", actions)?.id).toBe("nudge-big");
    expect(actionForKey(press("d", { ctrl: true }), "other", actions)?.id).toBe("duplicate");
    expect(
      actionForKey(press("d", { ctrl: true }), "other", actions, { accelerators: false }),
    ).toBeUndefined();
    // Redo's second shortcut is no menu accelerator: the key runs it.
    expect(
      actionForKey(press("z", { ctrl: true, shift: true }), "other", actions, {
        accelerators: false,
      })?.id,
    ).toBe("redo");
    expect(actionForKey(press("x", {}), "other", actions)).toBeUndefined();
  });

  test("Shift and a digit is the physical key, whatever it types; Mod and a digit is a tab (#167)", () => {
    const fit = (key: string, code?: string) =>
      actionForKey(
        { ...press(key, { shift: true }), ...(code === undefined ? {} : { code }) },
        "other",
        actions,
      )?.id;
    // A US keyboard types `!`, a French one `1`: both on the first key of the top row.
    expect(fit("!", "Digit1")).toBe("zoom-to-fit");
    expect(fit("1", "Digit1")).toBe("zoom-to-fit");
    expect(fit("@", "Digit2")).toBe("zoom-to-selection");
    expect(fit("!")).toBeUndefined();
    expect(actionForKey({ ...press("&", {}), code: "Digit1" }, "other", actions)).toBeUndefined();
    expect(actionForKey(press("1", { ctrl: true }), "other", actions)?.id).toBe("tab-1");
    expect(actionForKey(press("9", { meta: true }), "mac", actions)?.id).toBe("tab-9");
    expect(actionForKey(press("0", { ctrl: true }), "other", actions)?.id).toBe("zoom-to-100");
    expect(actionForKey(press("w", { ctrl: true }), "other", actions)?.id).toBe("close");
  });

  test("the menu runs the first shortcut with the modifier of an action it shows", () => {
    expect(handledByMenu(byId("undo"), "mac", 0)).toBe(true);
    expect(handledByMenu(byId("redo"), "mac", 1)).toBe(false);
    expect(handledByMenu(byId("delete"), "mac", 0)).toBe(false);
    expect(handledByMenu(byId("back"), "other", 0)).toBe(true);
    expect(handledByMenu(byId("bold"), "mac", 0)).toBe(false);
  });

  test.each([
    [{ key: "Z", mod: true, shift: true }, "CmdOrCtrl+Shift+Z", "⇧⌘Z", "Ctrl+Shift+Z"],
    [{ key: "=", mod: true }, "CmdOrCtrl+=", "⌘=", "Ctrl+="],
    [{ key: "Backspace" }, "Backspace", "⌫", "Backspace"],
    [{ key: "ArrowUp", shift: true }, "Shift+Up", "⇧↑", "Shift+↑"],
    [{ key: "Escape" }, "Esc", "Esc", "Esc"],
  ] as const)("%j is %s, %s on a Mac, %s elsewhere", (shortcut, accelerator, mac, other) => {
    expect(acceleratorOf(shortcut)).toBe(accelerator);
    expect(shortcutLabel(shortcut, "mac")).toBe(mac);
    expect(shortcutLabel(shortcut, "other")).toBe(other);
  });
});

describe("filterActions", () => {
  test("every word is part of the title, case ignored", () => {
    expect(ids("DUPL")).toEqual(["duplicate"]);
    expect(ids("zoom fit")).toEqual(["zoom-to-fit"]);
    expect(ids("fit zoom")).toEqual(["zoom-to-fit"]);
    expect(ids("nothing like it")).toEqual([]);
  });

  test("titles starting with the first word come first, then registry order", () => {
    // Zoom to Selection holds "sel" further in, before "Cancel, or Select Parent" in the registry.
    expect(ids("sel")).toEqual(["select-all", "zoom-to-selection", "select-parent"]);
    expect(ids("zoom to")).toEqual(["zoom-to-100", "zoom-to-fit", "zoom-to-selection"]);
  });

  test("an empty query keeps every action, in order", () => {
    expect(ids("  ")).toEqual(actions.map((action) => action.id));
  });
});
