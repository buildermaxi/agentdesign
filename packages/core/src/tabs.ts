import { MAX_LIBRARY_PATH_LENGTH } from "./library.ts";
import { readRemotePlace, type RemotePlace } from "./places.ts";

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
export const TAB_BAR_HEIGHT = 52;

/**
 * The color of the window and of a document's page before they paint, in each appearance of the
 * system: the canvas's color in the stylesheet (`--od-ui-canvas`), so that neither flashes white.
 */
export const WINDOW_COLORS = { light: "#f0f3f6", dark: "#181a1d" } as const;

/** A project of a server elsewhere, by the name it has there. */
export type TabSource = RemotePlace & { name: string };

/** A tab: an open document. */
export type TabEntry = {
  /** Names the tab while the app runs. */
  id: number;
  /** The file's name, without `.opendesign`. */
  name: string;
  path: string;
  /** Where the document is; `null`: on this machine, or where the page is from in a browser. */
  source: TabSource | null;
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
  /**
   * Where New makes a file: beside what shows. `null`: nowhere, as in a project one only views;
   * `source` as that of a tab.
   */
  makes: { source: TabSource | null } | null;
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

/** `value` as the source of a tab, `null` included; `undefined` when it is none. */
function readSource(value: unknown): TabSource | null | undefined {
  if (value === null) return null;
  if (!hasExactly(value, ["origin", "project", "name"])) return undefined;
  const { name, ...rest } = value;
  const place = readRemotePlace(rest);
  return place !== undefined && typeof name === "string" ? { ...place, name } : undefined;
}

function readMakes(value: unknown): TabsReport["makes"] | undefined {
  if (value === null) return null;
  const source = hasExactly(value, ["source"]) ? readSource(value.source) : undefined;
  return source === undefined ? undefined : { source };
}

function readTab(value: unknown): TabEntry | undefined {
  if (!hasExactly(value, ["id", "name", "path", "source", "unsaved", "agents"])) return undefined;
  const { id, name, path, unsaved } = value;
  const agents = readAgentNames(value.agents);
  if (!isTabId(id) || typeof name !== "string" || typeof unsaved !== "boolean") return undefined;
  if (typeof path !== "string" || path.length > MAX_LIBRARY_PATH_LENGTH) return undefined;
  const source = readSource(value.source);
  if (agents === undefined || source === undefined) return undefined;
  return { id, name, path, source, unsaved, agents };
}

/** `value` as a `TabsReport`, copied: each ID once, `active` one of them. */
export function readTabsReport(value: unknown): TabsReport | undefined {
  if (!hasExactly(value, ["tabs", "active", "makes", "windowButtons"])) return undefined;
  const { active, windowButtons } = value;
  if (!Array.isArray(value.tabs) || value.tabs.length > MAX_TABS) return undefined;
  const makes = readMakes(value.makes);
  if (makes === undefined || typeof windowButtons !== "boolean") return undefined;
  const tabs: TabEntry[] = [];
  const ids = new Set<number>();
  for (const item of value.tabs) {
    const tab = readTab(item);
    if (tab === undefined || ids.has(tab.id)) return undefined;
    ids.add(tab.id);
    tabs.push(tab);
  }
  if (active !== null && (!isTabId(active) || !ids.has(active))) return undefined;
  return { tabs, active, makes, windowButtons };
}
