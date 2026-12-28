import { MAX_LIBRARY_PATH_LENGTH } from "./library.ts";

/**
 * The window's tabs (#167): what the main process tells the tab bar. Home is
 * always the first tab and is not listed here; every other one is an open document.
 */

/** The most documents open at once. */
export const MAX_TABS = 50;

/**
 * The tab bar's height, in CSS pixels: the page of the window draws it, and the main process lays
 * the open document's page out below it.
 */
export const TAB_BAR_HEIGHT = 40;

/**
 * The color of the window and of a document's page before they paint, in each appearance of the
 * system: the canvas's color in the stylesheet (`--od-ui-canvas`), so that neither flashes white.
 */
export const WINDOW_COLORS = { light: "#e8e8e8", dark: "#1e1e1e" } as const;

/** A tab: an open document. */
export type TabEntry = {
  /** Names the tab while the app runs. */
  id: number;
  /** The file's name, without `.opendesign`. */
  name: string;
  path: string;
  /** A change is not on disk yet: its save is pending, or failed. */
  unsaved: boolean;
  /** The agents with working marks in it, by their self-reported name. */
  agents: string[];
};

export type TabsReport = {
  /** In the bar's order. */
  tabs: TabEntry[];
  /** The tab shown: an ID, or `null` for Home. */
  active: number | null;
  /** The bar holds the window's buttons at its left (a Mac, not in full screen). */
  windowButtons: boolean;
};

/** The most agents one tab names: past it, the rest are left out. */
export const MAX_TAB_AGENTS = 100;

/** `value` as a list of agent names, copied; `undefined` when it is not one. */
export function readAgentNames(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_TAB_AGENTS) return undefined;
  const names: string[] = [];
  for (const name of value) {
    if (typeof name !== "string") return undefined;
    names.push(name);
  }
  return names;
}

function isTabId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hasExactly(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function readTab(value: unknown): TabEntry | undefined {
  if (!hasExactly(value, ["id", "name", "path", "unsaved", "agents"])) return undefined;
  const { id, name, path, unsaved } = value;
  const agents = readAgentNames(value.agents);
  if (!isTabId(id) || typeof name !== "string" || typeof unsaved !== "boolean") return undefined;
  if (typeof path !== "string" || path.length > MAX_LIBRARY_PATH_LENGTH) return undefined;
  return agents === undefined ? undefined : { id, name, path, unsaved, agents };
}

/** `value` as a `TabsReport`, copied: each ID once, `active` one of them. */
export function readTabsReport(value: unknown): TabsReport | undefined {
  if (!hasExactly(value, ["tabs", "active", "windowButtons"])) return undefined;
  const { active, windowButtons } = value;
  if (!Array.isArray(value.tabs) || value.tabs.length > MAX_TABS) return undefined;
  if (typeof windowButtons !== "boolean") return undefined;
  const tabs: TabEntry[] = [];
  const ids = new Set<number>();
  for (const item of value.tabs) {
    const tab = readTab(item);
    if (tab === undefined || ids.has(tab.id)) return undefined;
    ids.add(tab.id);
    tabs.push(tab);
  }
  if (active !== null && (!isTabId(active) || !ids.has(active))) return undefined;
  return { tabs, active, windowButtons };
}
