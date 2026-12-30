/**
 * The one registry of the app's actions (#77): the
 * application menu, the keyboard handling, the command palette and the shortcut list are views of
 * it. It is plain data, here because the main process builds the menu and the renderer handles the
 * keys, and neither may import the other; what each action runs stays with its side.
 */

/** The platforms whose shortcuts differ: a Mac, and every other one (Windows, Linux). */
export type Platform = "mac" | "other";

/**
 * A key and its modifiers. `key` is a `KeyboardEvent.key` (a letter in upper case, `Space` for the
 * space bar); `mod` is ⌘ on a Mac and Ctrl elsewhere.
 */
export type Shortcut = {
  readonly key: string;
  readonly mod?: true;
  readonly shift?: true;
  readonly alt?: true;
  /**
   * The physical key (a `KeyboardEvent.code`) that also counts as `key`: Shift+1 types `!` on a US
   * keyboard and `1` on a French one, on the same key.
   */
  readonly code?: string;
};

/**
 * Where an action runs:
 * - `main`: the main process (files, history, the MCP server); the palette asks for it.
 * - `renderer`: the renderer (the canvas, the camera, the palette itself).
 * - `text`: the text editor on the canvas, whose keymap reads its keys here.
 * - `role`: a menu item Electron implements (the clipboard, Quit).
 * - `key`: a key the canvas handles as a gesture (held, repeated, cancelling one): listed with its
 *   shortcut, never run from the palette.
 */
export type ActionKind = "main" | "renderer" | "text" | "role" | "key";

/**
 * When a shortcut may fire:
 * - `global`: anywhere, while a text is edited too (on the canvas or in a field).
 * - `canvas`: only when no text is edited and no field has the focus.
 * - `text`: only while a text is edited on the canvas.
 */
export type ActionScope = "global" | "canvas" | "text";

export type MenuName = "File" | "Edit" | "View" | "Tools" | "Arrange" | "Tabs" | "MCP" | "Help";

export type ActionMenu = {
  readonly menu: MenuName;
  /** Items of one group sit together; a separator comes between groups of a menu. */
  readonly group: number;
  /** The platforms it is shown on; all by default. */
  readonly platforms?: readonly Platform[];
};

export type ActionDefinition = {
  readonly id: string;
  readonly title: string;
  readonly kind: ActionKind;
  readonly scope: ActionScope;
  /** The shortcuts on each platform, the first one shown in the menu and the palette. */
  readonly shortcuts: { readonly mac: readonly Shortcut[]; readonly other: readonly Shortcut[] };
  readonly menu?: ActionMenu;
  /** The Electron role of a `role` action. */
  readonly role?: "cut" | "copy" | "paste" | "quit";
  /**
   * The key fires whatever modifiers are held: a gesture key pressed while the pointer's modifiers
   * are (Escape during a Shift resize, Space during an Alt drag).
   */
  readonly anyModifiers?: true;
};

const mod = (key: string): Shortcut => ({ key, mod: true });
const modShift = (key: string): Shortcut => ({ key, mod: true, shift: true });
const bare = (key: string): Shortcut => ({ key });
const alt = (key: string): Shortcut => ({ key, alt: true });
const shifted = (key: string): Shortcut => ({ key, shift: true });
/** Shift and a digit of the top row, whatever that key types. */
const shiftedDigit = (digit: string): Shortcut => ({
  key: digit,
  shift: true,
  code: `Digit${digit}`,
});
/** The same shortcuts on every platform. */
const all = (...shortcuts: Shortcut[]) => ({ mac: shortcuts, other: shortcuts });
const ARROWS = ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"] as const;

type TabNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
/** Shows the `n`th tab (#167): 1 is Home. */
const showTab = <N extends TabNumber>(n: N) =>
  ({
    id: `tab-${n}`,
    title: `Show Tab ${n}`,
    kind: "main",
    scope: "global",
    shortcuts: all(mod(String(n))),
    menu: { menu: "Tabs", group: 2 },
  }) as const;

/** A tool of the canvas (#171): what the next press on it does. */
const tool = <Id extends string>(id: Id, title: string, key: string) =>
  ({
    id,
    title,
    kind: "renderer",
    scope: "canvas",
    shortcuts: all(bare(key)),
    menu: { menu: "Tools", group: 0 },
  }) as const;

/** Aligns or distributes the selected artboards and absolute nodes (#171). */
const arrange = <Id extends string>(id: Id, title: string, group: number) =>
  ({
    id,
    title,
    kind: "renderer",
    scope: "canvas",
    shortcuts: all(),
    menu: { menu: "Arrange", group },
  }) as const;

/** Every action, in the order of the menus and the shortcut list. */
export const ACTIONS = [
  // File
  {
    id: "new",
    title: "New",
    kind: "main",
    scope: "global",
    shortcuts: all(mod("N")),
    menu: { menu: "File", group: 0 },
  },
  {
    id: "open",
    title: "Open…",
    kind: "main",
    scope: "global",
    shortcuts: all(mod("O")),
    menu: { menu: "File", group: 0 },
  },
  // Home (#166): every project, in the first tab. The documents stay open (#167).
  {
    id: "home",
    title: "Home",
    kind: "main",
    scope: "global",
    shortcuts: all(modShift("H")),
    menu: { menu: "File", group: 1 },
  },
  {
    id: "close",
    title: "Close Tab",
    kind: "main",
    scope: "global",
    shortcuts: all(mod("W")),
    menu: { menu: "File", group: 1 },
  },
  // The document shown: its file renamed in its tab, moved, or copied elsewhere (#168).
  {
    id: "rename",
    title: "Rename",
    kind: "main",
    scope: "global",
    shortcuts: all(),
    menu: { menu: "File", group: 2 },
  },
  {
    id: "move-to",
    title: "Move to…",
    kind: "main",
    scope: "global",
    shortcuts: all(),
    menu: { menu: "File", group: 2 },
  },
  {
    id: "save-copy",
    title: "Save a Copy…",
    kind: "main",
    scope: "global",
    shortcuts: all(),
    menu: { menu: "File", group: 2 },
  },
  {
    id: "export",
    title: "Export…",
    kind: "main",
    scope: "global",
    shortcuts: all(modShift("E")),
    menu: { menu: "File", group: 2 },
  },
  {
    id: "export-bundle",
    title: "Export Bundle…",
    kind: "main",
    scope: "global",
    shortcuts: all(),
    menu: { menu: "File", group: 2 },
  },
  // The image library (#71): a view of the window, its confirmations in it.
  {
    id: "image-library",
    title: "Image Library",
    kind: "renderer",
    scope: "global",
    shortcuts: all(),
    menu: { menu: "File", group: 3 },
  },
  {
    id: "delete-unused-images",
    title: "Delete Unused Images…",
    kind: "renderer",
    scope: "global",
    shortcuts: all(),
    menu: { menu: "File", group: 3 },
  },
  {
    id: "empty-image-library",
    title: "Empty Image Library…",
    kind: "renderer",
    scope: "global",
    shortcuts: all(),
    menu: { menu: "File", group: 3 },
  },
  {
    id: "settings",
    title: "Settings",
    kind: "main",
    scope: "global",
    shortcuts: all(mod(",")),
    // On a Mac, it goes in the app menu (`menu.ts`).
    menu: { menu: "File", group: 4 },
  },
  {
    id: "quit",
    title: "Quit",
    kind: "role",
    role: "quit",
    scope: "global",
    shortcuts: all(mod("Q")),
    // On a Mac, Quit is in the app menu Electron builds.
    menu: { menu: "File", group: 5, platforms: ["other"] },
  },
  // Edit
  {
    id: "undo",
    title: "Undo",
    kind: "main",
    scope: "global",
    shortcuts: all(mod("Z")),
    menu: { menu: "Edit", group: 0 },
  },
  {
    id: "redo",
    title: "Redo",
    kind: "main",
    scope: "global",
    shortcuts: { mac: [modShift("Z"), mod("Y")], other: [mod("Y"), modShift("Z")] },
    menu: { menu: "Edit", group: 0 },
  },
  // For the text being edited, or the selected layers when there is none (#118), told by what has the
  // focus as the event of the clipboard comes. On a Mac, these shortcuts only exist as menu items.
  {
    id: "cut",
    title: "Cut",
    kind: "role",
    role: "cut",
    scope: "global",
    shortcuts: all(mod("X")),
    menu: { menu: "Edit", group: 1 },
  },
  {
    id: "copy",
    title: "Copy",
    kind: "role",
    role: "copy",
    scope: "global",
    shortcuts: all(mod("C")),
    menu: { menu: "Edit", group: 1 },
  },
  {
    id: "paste",
    title: "Paste",
    kind: "role",
    role: "paste",
    scope: "global",
    shortcuts: all(mod("V")),
    menu: { menu: "Edit", group: 1 },
  },
  {
    id: "duplicate",
    title: "Duplicate",
    kind: "renderer",
    scope: "canvas",
    shortcuts: all(mod("D")),
    menu: { menu: "Edit", group: 2 },
  },
  {
    id: "delete",
    title: "Delete",
    kind: "renderer",
    scope: "canvas",
    // A Mac keyboard's Delete is Backspace.
    shortcuts: {
      mac: [bare("Backspace"), bare("Delete")],
      other: [bare("Delete"), bare("Backspace")],
    },
    menu: { menu: "Edit", group: 2 },
  },
  {
    id: "select-all",
    title: "Select All",
    kind: "renderer",
    // In a text, it selects the text.
    scope: "global",
    shortcuts: all(mod("A")),
    menu: { menu: "Edit", group: 2 },
  },
  // Home's search field (#194).
  {
    id: "search-files",
    title: "Search Files",
    kind: "renderer",
    scope: "global",
    shortcuts: all(mod("F")),
    menu: { menu: "Edit", group: 3 },
  },
  // View
  {
    id: "command-palette",
    title: "Command Palette…",
    kind: "renderer",
    scope: "global",
    shortcuts: all(mod("K")),
    menu: { menu: "View", group: 0 },
  },
  {
    id: "zoom-in",
    title: "Zoom In",
    kind: "renderer",
    scope: "global",
    shortcuts: all(mod("=")),
    menu: { menu: "View", group: 1 },
  },
  {
    id: "zoom-out",
    title: "Zoom Out",
    kind: "renderer",
    scope: "global",
    shortcuts: all(mod("-")),
    menu: { menu: "View", group: 1 },
  },
  {
    id: "zoom-to-100",
    title: "Zoom to 100%",
    kind: "renderer",
    scope: "global",
    shortcuts: all(mod("0")),
    menu: { menu: "View", group: 2 },
  },
  {
    id: "zoom-to-fit",
    title: "Zoom to Fit",
    kind: "renderer",
    scope: "canvas",
    shortcuts: all(shiftedDigit("1")),
    menu: { menu: "View", group: 2 },
  },
  {
    id: "zoom-to-selection",
    title: "Zoom to Selection",
    kind: "renderer",
    scope: "canvas",
    shortcuts: all(shiftedDigit("2")),
    menu: { menu: "View", group: 2 },
  },
  // Tools (#171), in the order of the toolbar.
  tool("move-tool", "Move Tool", "V"),
  tool("frame-tool", "Frame Tool", "F"),
  tool("text-tool", "Text Tool", "T"),
  tool("comment-tool", "Comment Tool", "C"),
  // Space, held, does the same with any tool (`pan`).
  tool("hand-tool", "Hand Tool", "H"),
  {
    id: "place-image",
    title: "Place Image…",
    kind: "renderer",
    scope: "global",
    shortcuts: all(),
    menu: { menu: "Tools", group: 1 },
  },
  // Arrange (#171)
  arrange("align-left", "Align Left", 0),
  arrange("align-center", "Align Center", 0),
  arrange("align-right", "Align Right", 0),
  arrange("align-top", "Align Top", 1),
  arrange("align-middle", "Align Middle", 1),
  arrange("align-bottom", "Align Bottom", 1),
  arrange("distribute-horizontally", "Distribute Horizontally", 2),
  arrange("distribute-vertically", "Distribute Vertically", 2),
  // What the window showed before (#111). Outside a Mac, the keys of a browser and of a file manager:
  // no text field has a use for them there, while on a Mac ⌥← goes to the word before.
  {
    id: "back",
    title: "Back",
    kind: "main",
    scope: "global",
    shortcuts: { mac: [mod("[")], other: [alt("ArrowLeft")] },
    menu: { menu: "Tabs", group: 0 },
  },
  {
    id: "forward",
    title: "Forward",
    kind: "main",
    scope: "global",
    shortcuts: { mac: [mod("]")], other: [alt("ArrowRight")] },
    menu: { menu: "Tabs", group: 0 },
  },
  // Tabs (#167)
  {
    id: "next-tab",
    title: "Show Next Tab",
    kind: "main",
    scope: "global",
    shortcuts: all(modShift("]")),
    menu: { menu: "Tabs", group: 1 },
  },
  {
    id: "previous-tab",
    title: "Show Previous Tab",
    kind: "main",
    scope: "global",
    shortcuts: all(modShift("[")),
    menu: { menu: "Tabs", group: 1 },
  },
  showTab(1),
  showTab(2),
  showTab(3),
  showTab(4),
  showTab(5),
  showTab(6),
  showTab(7),
  showTab(8),
  showTab(9),
  // MCP
  {
    id: "agents",
    title: "Agents Panel",
    kind: "main",
    scope: "global",
    shortcuts: all(),
    menu: { menu: "MCP", group: 0 },
  },
  {
    id: "copy-mcp-url",
    title: "Copy MCP URL",
    kind: "main",
    scope: "global",
    shortcuts: all(),
    menu: { menu: "MCP", group: 0 },
  },
  // Help
  {
    id: "keyboard-shortcuts",
    title: "Keyboard Shortcuts",
    kind: "renderer",
    scope: "global",
    shortcuts: all(mod("/")),
    menu: { menu: "Help", group: 0 },
  },
  // The canvas
  {
    id: "edit-text",
    title: "Edit Text",
    kind: "renderer",
    scope: "canvas",
    shortcuts: all(bare("Enter")),
  },
  {
    id: "select-parent",
    title: "Cancel, or Select Parent",
    kind: "key",
    scope: "canvas",
    anyModifiers: true,
    shortcuts: all(bare("Escape")),
  },
  {
    id: "nudge",
    title: "Nudge by 1 px",
    kind: "key",
    scope: "canvas",
    shortcuts: all(...ARROWS.map(bare)),
  },
  {
    id: "nudge-big",
    title: "Nudge by 10 px",
    kind: "key",
    scope: "canvas",
    shortcuts: all(...ARROWS.map(shifted)),
  },
  {
    id: "pan",
    title: "Pan (hold and drag)",
    kind: "key",
    scope: "canvas",
    anyModifiers: true,
    shortcuts: all(bare("Space")),
  },
  // The text being edited on the canvas
  {
    id: "line-break",
    title: "Line Break",
    kind: "text",
    scope: "text",
    shortcuts: all(bare("Enter"), shifted("Enter")),
  },
  {
    id: "leave-text",
    title: "Stop Editing Text",
    kind: "text",
    scope: "text",
    shortcuts: all(bare("Escape"), mod("Enter")),
  },
  {
    id: "bold",
    title: "Bold",
    kind: "text",
    scope: "text",
    shortcuts: all(mod("B")),
  },
  {
    id: "italic",
    title: "Italic",
    kind: "text",
    scope: "text",
    shortcuts: all(mod("I")),
  },
  {
    id: "underline",
    title: "Underline",
    kind: "text",
    scope: "text",
    shortcuts: all(mod("U")),
  },
] as const satisfies readonly ActionDefinition[];

export type ActionId = (typeof ACTIONS)[number]["id"];
type IdOf<Kind extends ActionKind> = Extract<(typeof ACTIONS)[number], { kind: Kind }>["id"];
/** The actions the main process runs. */
export type MainActionId = IdOf<"main">;
/** The actions the renderer runs: from the menu (a `menu` message), a key or the palette. */
export type RendererActionId = IdOf<"renderer">;
/** The actions of the text editor's keymap. */
export type TextActionId = IdOf<"text">;

function idsOf<Kind extends ActionKind>(kind: Kind): readonly IdOf<Kind>[] {
  return ACTIONS.filter((action) => action.kind === kind).map((action) => action.id as IdOf<Kind>);
}

export const MAIN_ACTIONS: readonly MainActionId[] = idsOf("main");
export const RENDERER_ACTIONS: readonly RendererActionId[] = idsOf("renderer");

const BY_ID: ReadonlyMap<string, ActionDefinition> = new Map(
  ACTIONS.map((action) => [action.id, action]),
);

/** The action of ID `id`. */
export function actionById(id: ActionId): ActionDefinition {
  return BY_ID.get(id) as ActionDefinition;
}

/** `id` read as the ID of an action the main process runs, or `undefined`. */
export function readMainAction(id: unknown): MainActionId | undefined {
  return MAIN_ACTIONS.find((known) => known === id);
}

/** `id` read as the ID of an action the renderer runs, or `undefined`. */
export function readRendererAction(id: unknown): RendererActionId | undefined {
  return RENDERER_ACTIONS.find((known) => known === id);
}

/** Whether the palette lists `action`: what a person runs by name, not a key or a text's key. */
export function inPalette(action: ActionDefinition): boolean {
  return action.kind === "main" || action.kind === "renderer";
}

/** Whether `shortcut` has the platform modifier, or Alt: the menu registers it as an accelerator. */
export function isAccelerator(shortcut: Shortcut): boolean {
  return shortcut.mod === true || shortcut.alt === true;
}

/** Whether two shortcuts are the same keys. */
export function sameShortcut(a: Shortcut, b: Shortcut): boolean {
  return sameKey(a.key, b.key) && a.mod === b.mod && a.shift === b.shift && a.alt === b.alt;
}

/** Whether two keys of the registry (or `KeyboardEvent.key`s) are the same key. */
export function sameKey(a: string, b: string): boolean {
  return keyName(a) === keyName(b);
}

/** A key as the registry names it, in lower case: the space bar is `space`. */
function keyName(key: string): string {
  return (key === " " ? "Space" : key).toLowerCase();
}

/** The keys of a key event, as `KeyboardEvent` names them. */
export type KeyPress = {
  readonly key: string;
  /** The physical key, when known. */
  readonly code?: string;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
};

/** Whether `press` is `shortcut` on `platform`. */
export function matchesShortcut(press: KeyPress, shortcut: Shortcut, platform: Platform): boolean {
  const modifier = platform === "mac" ? press.metaKey : press.ctrlKey;
  // The other one of ⌘ and Ctrl is never part of a shortcut.
  const other = platform === "mac" ? press.ctrlKey : press.metaKey;
  if (other || modifier !== (shortcut.mod === true)) return false;
  if (press.shiftKey !== (shortcut.shift === true)) return false;
  if (press.altKey !== (shortcut.alt === true)) return false;
  return (
    sameKey(press.key, shortcut.key) ||
    (shortcut.code !== undefined && press.code === shortcut.code)
  );
}

/**
 * The action among `actions` that `press` is a shortcut of on `platform`, or `undefined`. With
 * `accelerators: false`, a menu item's first shortcut is left out if it is an accelerator
 * (`isAccelerator`): the menu runs it, not the key.
 */
export function actionForKey(
  press: KeyPress,
  platform: Platform,
  actions: readonly ActionDefinition[],
  options: { accelerators?: boolean } = {},
): ActionDefinition | undefined {
  return actions.find((action) =>
    action.shortcuts[platform].some(
      (shortcut, index) =>
        (action.anyModifiers === true
          ? sameKey(press.key, shortcut.key)
          : matchesShortcut(press, shortcut, platform)) &&
        (options.accelerators !== false || !handledByMenu(action, platform, index)),
    ),
  );
}

/**
 * Whether the menu runs the shortcut at `index` of `action` on `platform`: the first one, when it
 * is an accelerator and the action has a menu item there.
 */
export function handledByMenu(
  action: ActionDefinition,
  platform: Platform,
  index: number,
): boolean {
  const shortcut = action.shortcuts[platform][index];
  return (
    index === 0 &&
    shortcut !== undefined &&
    isAccelerator(shortcut) &&
    menuShownOn(action, platform)
  );
}

/** Whether `action` has a menu item on `platform`. */
export function menuShownOn(action: ActionDefinition, platform: Platform): boolean {
  const menu = action.menu;
  return menu !== undefined && (menu.platforms === undefined || menu.platforms.includes(platform));
}

const ELECTRON_KEYS: Readonly<Record<string, string>> = {
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  Escape: "Esc",
};

/** `shortcut` as an Electron accelerator. */
export function acceleratorOf(shortcut: Shortcut): string {
  const parts: string[] = [];
  if (shortcut.mod === true) parts.push("CmdOrCtrl");
  if (shortcut.alt === true) parts.push("Alt");
  if (shortcut.shift === true) parts.push("Shift");
  parts.push(ELECTRON_KEYS[shortcut.key] ?? shortcut.key);
  return parts.join("+");
}

const MAC_KEYS: Readonly<Record<string, string>> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Backspace: "⌫",
  Delete: "⌦",
  Enter: "↩",
  Escape: "Esc",
};
const OTHER_KEYS: Readonly<Record<string, string>> = {
  ArrowLeft: "←",
  ArrowRight: "→",
  ArrowUp: "↑",
  ArrowDown: "↓",
  Escape: "Esc",
};

/** `shortcut` as a person reads it on `platform`: `⇧⌘Z` on a Mac, `Ctrl+Shift+Z` elsewhere. */
export function shortcutLabel(shortcut: Shortcut, platform: Platform): string {
  if (platform === "mac") {
    const key = MAC_KEYS[shortcut.key] ?? shortcut.key;
    return `${shortcut.alt === true ? "⌥" : ""}${shortcut.shift === true ? "⇧" : ""}${
      shortcut.mod === true ? "⌘" : ""
    }${key}`;
  }
  const parts: string[] = [];
  if (shortcut.mod === true) parts.push("Ctrl");
  if (shortcut.alt === true) parts.push("Alt");
  if (shortcut.shift === true) parts.push("Shift");
  parts.push(OTHER_KEYS[shortcut.key] ?? shortcut.key);
  return parts.join("+");
}

/** Whether actions of scopes `a` and `b` can be asked for by the same key at the same time. */
export function scopesOverlap(a: ActionScope, b: ActionScope): boolean {
  return a === "global" || b === "global" || a === b;
}

/** Two actions that share a shortcut on a platform where both can fire. */
export type ShortcutClash = {
  platform: Platform;
  shortcut: Shortcut;
  actions: [string, string];
};

/** The shortcuts `actions` share on a platform, in scopes that overlap: none in the registry. */
export function shortcutClashes(actions: readonly ActionDefinition[]): ShortcutClash[] {
  const clashes: ShortcutClash[] = [];
  for (const platform of ["mac", "other"] as const) {
    const seen: { action: ActionDefinition; shortcut: Shortcut }[] = [];
    for (const action of actions) {
      for (const shortcut of action.shortcuts[platform]) {
        for (const earlier of seen) {
          const loose = earlier.action.anyModifiers === true || action.anyModifiers === true;
          const same = loose
            ? sameKey(earlier.shortcut.key, shortcut.key)
            : sameShortcut(earlier.shortcut, shortcut);
          if (same && scopesOverlap(earlier.action.scope, action.scope)) {
            clashes.push({ platform, shortcut, actions: [earlier.action.id, action.id] });
          }
        }
        seen.push({ action, shortcut });
      }
    }
  }
  return clashes;
}

/**
 * The actions of `actions` whose title holds every word of `query` (case ignored), those whose
 * title starts with its first word first, each group in registry order.
 */
export function filterActions<T extends ActionDefinition>(
  actions: readonly T[],
  query: string,
): T[] {
  const words = query
    .toLowerCase()
    .split(/\s+/)
    .filter((word) => word !== "");
  if (words.length === 0) return [...actions];
  const matching = actions.filter((action) => {
    const title = action.title.toLowerCase();
    return words.every((word) => title.includes(word));
  });
  const first = words[0] as string;
  const starts = (action: T) => action.title.toLowerCase().startsWith(first);
  return [...matching.filter(starts), ...matching.filter((action) => !starts(action))];
}
