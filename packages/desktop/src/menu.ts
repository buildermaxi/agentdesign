import {
  actionById,
  ACTIONS,
  type ActionDefinition,
  acceleratorOf,
  isAccelerator,
  type MainActionId,
  type MenuName,
  menuShownOn,
  type Platform,
  readMainAction,
  readRendererAction,
  type RendererActionId,
  type RunnableActionId,
} from "@opendesign/core";
import type { MenuItemConstructorOptions } from "electron";

/** The application menu's menus, in order; a Mac's app menu comes first. */
export const MENU_ORDER: readonly MenuName[] = [
  "File",
  "Edit",
  "View",
  "Tools",
  "Arrange",
  "Tabs",
  "MCP",
  "Help",
];

/** What the menu's items run, and how some of them read now. */
export type MenuRunners = {
  /** Each main process action: the menu item's click and the palette's `run-action`. */
  main: Readonly<Record<MainActionId, () => void>>;
  /** A renderer action: sent to the renderer as a `menu` message. */
  renderer: (action: RendererActionId) => void;
  /** A label that differs from the action's title (Copy MCP URL shows the URL). */
  labels?: Partial<Readonly<Record<RunnableActionId, string>>>;
  /** The items disabled from the start. */
  disabled?: ReadonlySet<RunnableActionId>;
};

/**
 * The application menu on `platform`, generated from the registry (`ACTIONS`): every item is an
 * action, its ID the action's, its accelerator the action's first shortcut. A shortcut without the
 * platform modifier (Delete) is shown but not registered: the renderer handles that key, so a text
 * field keeps it.
 */
export function menuTemplate(
  platform: Platform,
  runners: MenuRunners,
): MenuItemConstructorOptions[] {
  const isMac = platform === "mac";
  const template: MenuItemConstructorOptions[] = isMac ? [appMenu(platform, runners)] : [];
  for (const name of MENU_ORDER) {
    const submenu: MenuItemConstructorOptions[] = [];
    let group: number | null = null;
    for (const action of ACTIONS as readonly ActionDefinition[]) {
      if (action.menu?.menu !== name || !menuShownOn(action, platform)) continue;
      if (isMac && action.id === "settings") continue;
      if (group !== null && action.menu.group !== group) submenu.push({ type: "separator" });
      group = action.menu.group;
      submenu.push(menuItem(action, platform, runners));
    }
    if (submenu.length > 0) template.push({ label: name, submenu });
  }
  return template;
}

/** A Mac's app menu: the one Electron builds, and Settings where every app of a Mac has it. */
function appMenu(platform: Platform, runners: MenuRunners): MenuItemConstructorOptions {
  const separator = { type: "separator" } as const;
  return {
    role: "appMenu",
    submenu: [
      { role: "about" },
      separator,
      menuItem(actionById("settings"), platform, runners),
      separator,
      { role: "services" },
      separator,
      { role: "hide" },
      { role: "hideOthers" },
      { role: "unhide" },
      separator,
      { role: "quit" },
    ],
  };
}

function menuItem(
  action: ActionDefinition,
  platform: Platform,
  runners: MenuRunners,
): MenuItemConstructorOptions {
  const shortcut = action.shortcuts[platform][0];
  const keys: MenuItemConstructorOptions =
    shortcut === undefined
      ? {}
      : { accelerator: acceleratorOf(shortcut), registerAccelerator: isAccelerator(shortcut) };
  if (action.role !== undefined) return { id: action.id, role: action.role, ...keys };
  const main = readMainAction(action.id);
  const renderer = readRendererAction(action.id);
  const id = main ?? renderer;
  if (id === undefined) throw new Error(`The action ${action.id} has a menu item but no runner.`);
  return {
    id,
    label: runners.labels?.[id] ?? action.title,
    ...keys,
    ...(runners.disabled?.has(id) === true ? { enabled: false } : {}),
    click: () => {
      if (main !== undefined) runners.main[main]();
      else if (renderer !== undefined) runners.renderer(renderer);
    },
  };
}

/** The runnable actions with a menu item on `platform`. */
export function menuActions(platform: Platform): RunnableActionId[] {
  return (ACTIONS as readonly ActionDefinition[]).flatMap((action) => {
    if (!menuShownOn(action, platform)) return [];
    const id = readMainAction(action.id) ?? readRendererAction(action.id);
    return id === undefined ? [] : [id];
  });
}
