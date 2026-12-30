import { describe, expect, test } from "bun:test";
import {
  ACTIONS,
  type ActionDefinition,
  actionForKey,
  type Document,
  type RendererMessage,
  shortcutLabel,
} from "@opendesign/core";
import { settle } from "./helpers.ts";
import { editorOn } from "./renderer.ts";

const actions: readonly ActionDefinition[] = ACTIONS;

/** A renderer with its document open, and the palette's controls. */
function opened() {
  const e = editorOn({}, { animations: false });
  const dom = e.container.ownerDocument;
  const input = () => e.container.querySelector<HTMLInputElement>(".od-palette-input");
  const rows = () =>
    [...e.container.querySelectorAll<HTMLElement>(".od-palette-row")].map((row) => ({
      id: row.dataset.action,
      disabled: row.getAttribute("aria-disabled") === "true",
      active: row.getAttribute("aria-selected") === "true",
    }));
  const key = (target: EventTarget, name: string) => {
    const init = { key: name, bubbles: true, cancelable: true };
    const event = new e.window.KeyboardEvent("keydown", init);
    target.dispatchEvent(event as unknown as Event);
    target.dispatchEvent(new e.window.KeyboardEvent("keyup", init) as never);
    return event;
  };
  const type = async (text: string) => {
    const field = input()!;
    field.value = text;
    field.dispatchEvent(new e.window.Event("input", { bubbles: true }) as unknown as Event);
    await settle();
  };
  const document = () => (e.ask({ kind: "read" }) as { document: Document }).document;
  const availability = () =>
    e.sent.findLast(
      (message): message is Extract<RendererMessage, { type: "availability" }> =>
        message.type === "availability",
    )?.available;
  return { ...e, dom, input, rows, key, type, document, availability };
}

describe("the command palette", () => {
  test("typing part of an action's name and pressing Enter runs it", async () => {
    const p = opened();
    p.menu("select-all");
    const before = Object.keys(p.document().nodes).length;
    p.menu("command-palette");
    await settle();
    expect(p.dom.activeElement).toBe(p.input());
    await p.type("dupl");
    expect(p.rows()).toEqual([{ id: "duplicate", disabled: false, active: true }]);
    p.key(p.input()!, "Enter");
    await settle();
    expect(p.input()).toBe(null);
    // Both artboards, Card and Inner copied.
    expect(Object.keys(p.document().nodes)).toHaveLength(before + 4);
  });

  test("an action that cannot run now is dimmed, skipped by the arrows and never run", async () => {
    const p = opened();
    p.menu("command-palette");
    await settle();
    // Nothing is selected: Duplicate is there, dimmed.
    await p.type("dupl");
    expect(p.rows()).toEqual([{ id: "duplicate", disabled: true, active: false }]);
    const before = JSON.stringify(p.document());
    p.key(p.input()!, "Enter");
    await settle();
    expect(p.input()).not.toBe(null);
    expect(JSON.stringify(p.document())).toBe(before);

    await p.type("");
    const all = p.rows();
    const enabled = all.filter((row) => !row.disabled).map((row) => row.id);
    expect(all.some((row) => row.disabled)).toBe(true);
    const down = async (times: number): Promise<(string | undefined)[]> => {
      if (times === 0) return [];
      p.key(p.input()!, "ArrowDown");
      await settle();
      return [p.rows().find((row) => row.active)?.id, ...(await down(times - 1))];
    };
    const visited = [all.find((row) => row.active)?.id, ...(await down(enabled.length + 1))];
    // Down from the first action that may run to the last, then it stays there.
    expect(visited).toEqual([...enabled, enabled.at(-1), enabled.at(-1)]);
    p.key(p.input()!, "ArrowUp");
    await settle();
    expect(p.rows().find((row) => row.active)?.id).toBe(enabled.at(-2));
  });

  test("the palette lists what a person runs by name, not keys or a text's formatting", async () => {
    const p = opened();
    p.menu("command-palette");
    await settle();
    const listed = p.rows().map((row) => row.id);
    expect(listed).toContain("undo");
    expect(listed).toContain("text-tool");
    for (const id of ["nudge", "pan", "bold", "line-break", "copy", "quit"]) {
      expect(listed).not.toContain(id);
    }
  });

  test("the main process's actions are asked of it", async () => {
    const p = opened();
    p.menu("command-palette");
    await settle();
    await p.type("undo");
    p.key(p.input()!, "Enter");
    await settle();
    expect(p.sent.findLast((message) => message.type === "run-action")).toEqual({
      type: "run-action",
      action: "undo",
    });
  });

  test("a click runs a row; Escape or a press outside closes, the focus back where it was", async () => {
    const p = opened();
    const button = p.container.querySelector<HTMLButtonElement>(".od-panel-toggle")!;
    button.focus();
    p.menu("command-palette");
    await settle();
    expect(p.dom.activeElement).toBe(p.input());
    p.key(p.input()!, "Escape");
    await settle();
    expect(p.input()).toBe(null);
    expect(p.dom.activeElement).toBe(button);

    p.menu("command-palette");
    await settle();
    const backdrop = p.container.querySelector<HTMLElement>(".od-palette-backdrop")!;
    backdrop.dispatchEvent(
      new p.window.PointerEvent("pointerdown", { bubbles: true, cancelable: true }) as never,
    );
    await settle();
    expect(p.input()).toBe(null);

    p.menu("select-all");
    p.menu("command-palette");
    await settle();
    await p.type("zoom to sel");
    p.container.querySelector<HTMLElement>('[data-action="zoom-to-selection"]')!.click();
    await settle();
    expect(p.input()).toBe(null);
  });

  test("while it is open, only its own shortcuts and its field's run: the same one closes it", async () => {
    const p = opened();
    p.menu("select-all");
    p.menu("command-palette");
    await settle();
    expect(p.availability()).toEqual([
      "undo",
      "redo",
      "select-all",
      "command-palette",
      "keyboard-shortcuts",
    ]);
    const before = JSON.stringify(p.document());
    p.menu("delete");
    p.menu("duplicate");
    expect(JSON.stringify(p.document())).toBe(before);
    // The canvas's keys are the field's: an arrow nudges nothing.
    p.key(p.input()!, "ArrowRight");
    p.key(p.input()!, "Delete");
    expect(JSON.stringify(p.document())).toBe(before);
    // Select All and Undo are its field's.
    await p.type("zoom");
    p.input()!.setSelectionRange(0, 0);
    p.menu("select-all");
    expect([p.input()!.selectionStart, p.input()!.selectionEnd]).toEqual([0, 4]);
    expect(p.ask({ kind: "undo" })).toEqual({ ok: true, patches: [] });
    expect(JSON.stringify(p.document())).toBe(before);
    p.menu("command-palette");
    await settle();
    expect(p.input()).toBe(null);
    expect(p.availability()).toContain("duplicate");
  });
});

describe("the shortcut list", () => {
  test("lists every action of the registry with its shortcuts, under its menu or context", async () => {
    const p = opened();
    p.menu("keyboard-shortcuts");
    await settle();
    expect(p.rows().map((row) => row.id)).toEqual(actions.map((action) => action.id));
    const row = (id: string) =>
      p.container.querySelector<HTMLElement>(`.od-palette-row[data-action="${id}"]`)!;
    expect([...row("redo").querySelectorAll("kbd")].map((kbd) => kbd.textContent)).toEqual([
      "Ctrl+Y",
      "Ctrl+Shift+Z",
    ]);
    expect(row("delete").textContent).toContain(shortcutLabel({ key: "Backspace" }, "other"));
    expect(row("new").dataset.section).toBe("File");
    expect(row("move-tool").dataset.section).toBe("Tools");
    expect(row("align-left").dataset.section).toBe("Arrange");
    expect(row("line-break").dataset.section).toBe("Text");
    expect(row("open").dataset.section).toBeUndefined();
    await p.type("nudge");
    expect(p.rows().map((entry) => entry.id)).toEqual(["nudge", "nudge-big"]);
    // Enter runs nothing from the list.
    p.key(p.input()!, "Enter");
    await settle();
    expect(p.input()).not.toBe(null);
    p.menu("command-palette");
    await settle();
    expect(p.input()?.placeholder).toBe("Search commands…");
  });
});

describe("availability", () => {
  test("follows the document, the selection and the focus", async () => {
    const p = opened();
    await settle();
    expect(p.availability()).toContain("zoom-in");
    expect(p.availability()).toContain("undo");
    expect(p.availability()).not.toContain("redo");
    expect(p.availability()).not.toContain("duplicate");
    p.menu("select-all");
    await settle();
    expect(p.availability()).toContain("duplicate");
    expect(p.availability()).toContain("delete");
    // In a text field, the canvas's actions are off; Select All is the field's.
    const field = p.dom.createElement("input");
    p.container.append(field);
    field.focus();
    await settle();
    expect(p.availability()).not.toContain("duplicate");
    expect(p.availability()).toContain("select-all");
    expect(p.availability()).toContain("zoom-in");
    // The main process's say: Copy MCP URL with the server off.
    expect(p.availability()).toContain("copy-mcp-url");
    p.deliver({ type: "unavailable", actions: ["copy-mcp-url"] });
    await settle();
    expect(p.availability()).not.toContain("copy-mcp-url");
  });

  test("with no document open, the files, the library, the palette and the list", async () => {
    const p = opened();
    p.unload();
    await settle();
    expect(p.availability()).toEqual([
      "new",
      "open",
      "settings",
      // The main process says when there is nowhere to go (#111).
      "back",
      "forward",
      // The tabs, from Home too (#167).
      "next-tab",
      "previous-tab",
      ...([1, 2, 3, 4, 5, 6, 7, 8, 9] as const).map((n) => `tab-${n}` as const),
      "agents",
      "copy-mcp-url",
      // The image library is the app's, not the document's (#71).
      "image-library",
      "delete-unused-images",
      "empty-image-library",
      "command-palette",
      "keyboard-shortcuts",
    ]);
    p.menu("command-palette");
    await settle();
    expect(p.input()).not.toBe(null);
    // Its field's Select All, Undo and Redo, with no document too (review of #156).
    expect(p.availability()).toEqual([
      "undo",
      "redo",
      "select-all",
      "command-palette",
      "keyboard-shortcuts",
    ]);
  });
});

describe("shortcuts", () => {
  test("typing in a text never triggers a canvas shortcut", async () => {
    const p = opened();
    p.menu("select-all");
    const field = p.dom.createElement("input");
    p.container.append(field);
    field.focus();
    const before = JSON.stringify(p.document());
    const selection = p.ask({ kind: "selection" });
    const cursor = p.container.querySelector<HTMLElement>(".od-viewport")!.style.cursor;
    const sent = p.sent.length;
    for (const action of actions.filter((entry) => entry.scope === "canvas")) {
      for (const shortcut of action.shortcuts.other) {
        const init = {
          key: shortcut.key === "Space" ? " " : shortcut.key,
          ctrlKey: shortcut.mod === true,
          shiftKey: shortcut.shift === true,
          altKey: shortcut.alt === true,
          bubbles: true,
          cancelable: true,
        };
        field.dispatchEvent(new p.window.KeyboardEvent("keydown", init) as never);
        field.dispatchEvent(new p.window.KeyboardEvent("keyup", init) as never);
      }
      // Its menu item does nothing either.
      if (action.menu !== undefined) p.menu(action.id as never);
    }
    await settle();
    expect(JSON.stringify(p.document())).toBe(before);
    expect(p.ask({ kind: "selection" })).toEqual(selection);
    expect(p.container.querySelector<HTMLElement>(".od-viewport")!.style.cursor).toBe(cursor);
    // Nothing was saved, and nothing asked of the main process.
    expect(
      p.sent
        .slice(sent)
        .filter((message) => ["save", "change", "run-action"].includes(message.type)),
    ).toEqual([]);
  });

  test("a key outside the registry does nothing on the canvas", async () => {
    const p = opened();
    p.click(30, 30);
    const selection = p.ask({ kind: "selection" });
    expect(selection).toEqual({ ok: true, nodeIds: [p.ids.Card] });
    const before = JSON.stringify(p.document());
    const camera = p.shownCamera();
    const sent = p.sent.length;
    const keys = [
      ..."abcdefghijklmnopqrstuvwxyz0123456789=-[]\\;',./`",
      "Enter",
      "Escape",
      "Tab",
      "Backspace",
      "Delete",
      " ",
      "Home",
      "End",
      "PageUp",
      "PageDown",
      "ArrowLeft",
      "ArrowRight",
      "ArrowUp",
      "ArrowDown",
      "F1",
      "F2",
      "F12",
    ];
    const modifiers = [
      {},
      { shiftKey: true },
      { ctrlKey: true },
      { altKey: true },
      { metaKey: true },
    ];
    let tried = 0;
    for (const key of keys) {
      for (const modifier of modifiers) {
        const press = {
          key,
          ctrlKey: false,
          metaKey: false,
          shiftKey: false,
          altKey: false,
          ...modifier,
        };
        if (actionForKey(press, "other", actions) !== undefined) continue;
        tried++;
        const event = new p.window.KeyboardEvent("keydown", { ...press, cancelable: true });
        p.window.dispatchEvent(event);
        p.window.dispatchEvent(new p.window.KeyboardEvent("keyup", press));
        expect([key, modifier, event.defaultPrevented]).toEqual([key, modifier, false]);
      }
    }
    await settle();
    expect(tried).toBeGreaterThan(250);
    expect(JSON.stringify(p.document())).toBe(before);
    expect(p.ask({ kind: "selection" })).toEqual(selection);
    expect(p.shownCamera()).toEqual(camera);
    expect(p.sent.slice(sent).filter((message) => message.type === "run-action")).toEqual([]);
  });

  test("a shortcut the menu does not run is run by the renderer: Redo's second", async () => {
    const p = opened();
    p.window.dispatchEvent(
      new p.window.KeyboardEvent("keydown", {
        key: "Z",
        ctrlKey: true,
        shiftKey: true,
        cancelable: true,
      }) as never,
    );
    await settle();
    // Nothing to redo yet: it does not run.
    expect(p.sent.filter((message) => message.type === "run-action")).toEqual([]);
    p.run("createPage", { name: "Two" });
    p.ask({ kind: "undo" });
    await settle();
    const event = new p.window.KeyboardEvent("keydown", {
      key: "Z",
      ctrlKey: true,
      shiftKey: true,
      cancelable: true,
    });
    p.window.dispatchEvent(event as never);
    expect(event.defaultPrevented).toBe(true);
    expect(p.sent.at(-1)).toEqual({ type: "run-action", action: "redo" });
    // Its first shortcut is the menu's: the key alone does nothing here.
    const menuKey = new p.window.KeyboardEvent("keydown", {
      key: "y",
      ctrlKey: true,
      cancelable: true,
    });
    p.window.dispatchEvent(menuKey as never);
    expect(menuKey.defaultPrevented).toBe(false);
  });
});

describe("review of #156", () => {
  test("while it is open, a key that reaches the window or another element runs nothing behind it", async () => {
    const p = opened();
    p.menu("select-all");
    p.menu("command-palette");
    await settle();
    const before = JSON.stringify(p.document());
    // A press on an empty part of the overlay leaves the focus in its field.
    const press = new p.window.PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    p.container.querySelector(".od-palette")!.dispatchEvent(press as never);
    expect(press.defaultPrevented).toBe(true);
    // The key reaches the window (the focus went to the page) or the layers tree (a rename's blur
    // gave it the focus back): nothing behind the overlay runs, and the focus comes back.
    p.key(p.window as unknown as EventTarget, "Backspace");
    const tree = p.container.querySelector<HTMLElement>(".od-layers-tree")!;
    tree.focus();
    await settle();
    expect(p.dom.activeElement).toBe(p.input());
    p.key(tree, "Delete");
    p.key(tree, "ArrowDown");
    await settle();
    expect(JSON.stringify(p.document())).toBe(before);
    expect(p.input()).not.toBe(null);
  });

  test("an open palette follows what may run: an agent's write, a document opened", async () => {
    const p = opened();
    p.menu("select-all");
    p.menu("command-palette");
    await settle();
    await p.type("dupl");
    expect(p.rows()).toEqual([{ id: "duplicate", disabled: false, active: true }]);
    p.run("deleteNodes", { nodeIds: [p.ids.A, p.ids.D] });
    await settle();
    expect(p.rows()).toEqual([{ id: "duplicate", disabled: true, active: false }]);
    // Enter runs nothing, and the palette stays open.
    p.key(p.input()!, "Enter");
    await settle();
    expect(p.input()).not.toBe(null);
  });

  test("a gesture that begins makes Redo available at once: it cancels the gesture", async () => {
    const p = opened();
    await settle();
    // Nothing was undone: Redo has nothing to do yet. The artboard is selected first: the press
    // that starts the drag changes no selection.
    p.click(80, 90);
    await settle();
    expect(p.availability()).not.toContain("redo");
    p.pointer("pointerdown", 80, 90);
    p.pointer("pointermove", 110, 120);
    await settle();
    expect(p.availability()).toContain("redo");
    p.pointer("pointerup", 110, 120);
    await settle();
    expect(p.availability()).not.toContain("redo");
  });
});
