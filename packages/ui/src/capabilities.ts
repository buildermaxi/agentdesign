import { type ActionDefinition, ACTIONS } from "@opendesign/core";

/**
 * What the renderer has around it (#266): everything in the app's window; in a browser, not the
 * app's main process. What is not there is not shown at all: a control that could never work is no
 * control. Whether the person may write is a matter of each document (`HumanSession.writable`).
 */
export type Capabilities = {
  /**
   * The app's main process is behind the bridge: its menu and its shortcuts, file pickers, the
   * files on the disk, the installed fonts.
   */
  native: boolean;
};

export const APP_CAPABILITIES: Capabilities = { native: true };

/** The actions that change the document: none runs, nor shows, on one that is only followed. */
export const WRITING: ReadonlySet<string> = new Set([
  "undo",
  "redo",
  "duplicate",
  "delete",
  "frame-tool",
  "text-tool",
  "comment-tool",
  "place-image",
  "align-left",
  "align-center",
  "align-right",
  "align-top",
  "align-middle",
  "align-bottom",
  "distribute-horizontally",
  "distribute-vertically",
  "edit-text",
  "nudge",
  "nudge-big",
]);

const NATIVE: ReadonlySet<string> = new Set([
  "new",
  "open",
  "rename",
  "move-to",
  "save-copy",
  "export",
  "export-bundle",
  "delete-unused-images",
  "empty-image-library",
  "agents",
  "settings",
  // A browser has its own, with their keys: each design shown is in its history.
  "back",
  "forward",
  // A page has no way yet to add an image to the library of its server.
  "place-image",
]);

/**
 * The shortcuts a browser keeps for its own tabs and windows: most never reach the page, and the
 * person expects the others to do what they do everywhere.
 */
const BROWSER_KEYS: ReadonlySet<string> = new Set(["close", "next-tab", "previous-tab"]);

function isThere(action: ActionDefinition, { native }: Capabilities): boolean {
  // Quitting is the app's. Cut, Copy and Paste have their keys in a browser too: they are listed with
  // the others, the palette running none of them (`inPalette`).
  return native || (action.role !== "quit" && !NATIVE.has(action.id));
}

const withoutKeys = (action: ActionDefinition): ActionDefinition => ({
  ...action,
  shortcuts: { mac: [], other: [] },
});

/** The actions of the registry that exist here, with the shortcuts that reach the page. */
export function actionsFor(capabilities: Capabilities): readonly ActionDefinition[] {
  return (
    (ACTIONS as readonly ActionDefinition[])
      .filter((action) => isThere(action, capabilities))
      // Without its keys, picking a tab by its place is nothing the tab bar does not do.
      .filter(({ id }) => capabilities.native || !/^tab-\d$/.test(id))
      .map((action) =>
        capabilities.native || !BROWSER_KEYS.has(action.id) ? action : withoutKeys(action),
      )
  );
}
