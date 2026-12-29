import { describe, expect, test } from "bun:test";
import {
  ACTIONS,
  type ActionDefinition,
  acceleratorOf,
  isAccelerator,
  MAIN_ACTIONS,
  type MainActionId,
  menuShownOn,
  type Platform,
} from "@opendesign/core";
import type { MenuItemConstructorOptions } from "electron";
import { menuActions, menuTemplate } from "../src/menu.ts";

const actions: readonly ActionDefinition[] = ACTIONS;
/** The one menu of Electron's own items, Settings among them: the Mac's app menu. */
const EXEMPT_ROLES: ReadonlySet<string> = new Set(["appMenu"]);

function build(platform: Platform) {
  const ran: string[] = [];
  const main = Object.fromEntries(
    MAIN_ACTIONS.map((id) => [id, () => void ran.push(id)]),
  ) as Record<MainActionId, () => void>;
  const template = menuTemplate(platform, {
    main,
    renderer: (action) => ran.push(`renderer:${action}`),
    labels: { "copy-mcp-url": "Copy MCP URL (http://x)" },
    disabled: new Set(["copy-mcp-url"]),
  });
  return { template, ran };
}

/** Every item of `template`, its submenus' included. */
function items(template: readonly MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return template.flatMap((item) => [
    item,
    ...(Array.isArray(item.submenu) ? items(item.submenu) : []),
  ]);
}

describe.each(["mac", "other"] as const)("the menu on %s", (platform) => {
  test("every item is an action of the registry, in its menu, with its first shortcut", () => {
    const { template } = build(platform);
    for (const menu of template) {
      if (menu.role !== undefined) {
        expect(EXEMPT_ROLES.has(menu.role)).toBe(true);
        continue;
      }
      expect(Array.isArray(menu.submenu)).toBe(true);
      for (const item of menu.submenu as MenuItemConstructorOptions[]) {
        if (item.type === "separator") continue;
        const action = actions.find((entry) => entry.id === item.id);
        expect(action, `the menu item ${item.label ?? item.role}`).toBeDefined();
        if (action === undefined) continue;
        expect(action.menu?.menu).toBe(menu.label as never);
        expect(item.role).toBe(action.role);
        const shortcut = action.shortcuts[platform][0];
        expect(item.accelerator).toBe(shortcut === undefined ? undefined : acceleratorOf(shortcut));
        // A key without the modifier (Delete) is shown, but the renderer handles it.
        expect(item.registerAccelerator).toBe(
          shortcut === undefined ? undefined : isAccelerator(shortcut),
        );
      }
    }
  });

  test("every action with a menu item on the platform has one, once", () => {
    const ids = items(build(platform).template).flatMap((item) => item.id ?? []);
    const expected = actions.filter((action) => menuShownOn(action, platform)).map((a) => a.id);
    expect(ids.toSorted()).toEqual(expected.toSorted());
    const runnable = expected.filter(
      (id) => actions.find((action) => action.id === id)?.kind !== "role",
    );
    expect<string[]>(menuActions(platform)).toEqual(runnable);
  });

  test("a click runs the main process's action, or asks the renderer for its own", () => {
    const { template, ran } = build(platform);
    const byId = new Map(items(template).map((item) => [item.id, item]));
    byId.get("undo")?.click?.({} as never, undefined, {} as never);
    byId.get("zoom-in")?.click?.({} as never, undefined, {} as never);
    byId.get("command-palette")?.click?.({} as never, undefined, {} as never);
    expect(ran).toEqual(["undo", "renderer:zoom-in", "renderer:command-palette"]);
    expect(byId.get("copy-mcp-url")?.label).toBe("Copy MCP URL (http://x)");
    expect(byId.get("copy-mcp-url")?.enabled).toBe(false);
    expect(byId.get("undo")?.enabled).toBeUndefined();
  });
});

test("Quit is in the File menu except on a Mac, where the app menu has it", () => {
  const ids = (platform: Platform) => items(build(platform).template).map((item) => item.id);
  expect(ids("other")).toContain("quit");
  expect(ids("mac")).not.toContain("quit");
  expect(build("mac").template[0]?.role).toBe("appMenu");
});

/** The menu that has Settings on `platform`, once its item was tried. */
function settingsMenu(platform: Platform) {
  const { template, ran } = build(platform);
  const menu = template.find((each) => items([each]).some((item) => item.id === "settings"));
  const item = items(template).find((each) => each.id === "settings");
  item?.click?.({} as never, undefined, {} as never);
  expect(ran).toEqual(["settings"]);
  expect(item?.accelerator).toBe("CmdOrCtrl+,");
  return menu?.label ?? menu?.role;
}

test("Settings is in the app menu of a Mac, and in the File menu elsewhere", () => {
  expect(settingsMenu("mac")).toBe("appMenu");
  expect(settingsMenu("other")).toBe("File");
});
