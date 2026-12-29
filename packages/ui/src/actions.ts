import {
  type ActionDefinition,
  actionForKey,
  inPalette,
  MAIN_ACTIONS,
  type Platform,
  RENDERER_ACTIONS,
  type RunnableActionId,
} from "@opendesign/core";
import { type ReadonlySignal, signal } from "@preact/signals";
import { h, render } from "preact";
import { OVERLAY_ATTRIBUTE, Palette, type PaletteMode } from "./palette.tsx";

/** What the renderer's actions need from the app. */
export type ActionHost = {
  platform: Platform;
  /** The actions there are: the lists show these alone (`actionsFor`). */
  actions: readonly ActionDefinition[];
  /** The app's menu runs its items' shortcuts. Without it, they run here. */
  menu: boolean;
  /**
   * Whether `id` may run now, with the focus on `focus` (before the palette opened, while it is
   * open): a document open, a selection, no text edited for a canvas action.
   */
  available(id: RunnableActionId, focus: Element | null): boolean;
  /** A dialog is over what the page shows: neither the palette nor the shortcut list opens. */
  covered?(): boolean;
  /** What stays clear and in use above the overlay (the tab bar): its height in pixels. */
  clear?: number;
  /** Runs `id`, which may run: the main process's through the bridge, the renderer's here. */
  run(id: RunnableActionId): void;
  /** Tells the main process which actions may run now, when that changes. */
  sendAvailability(available: RunnableActionId[]): void;
};

export type Actions = {
  /** Runs `id` from the menu or a shortcut, if it may run now. */
  run(id: RunnableActionId): void;
  /** Whether `id` may run now. */
  available(id: RunnableActionId): boolean;
  /** What the overlay shows, or `null` while it is closed. */
  mode(): PaletteMode | null;
  /** Closes the overlay, if it is open. */
  close(): void;
  /** Something that decides what may run changed: the availability is sent again if it did. */
  changed(): void;
  /** Changes when what may run might have: what shows actions is drawn again. */
  readonly version: ReadonlySignal<number>;
};

const RUNNABLE: readonly RunnableActionId[] = [...MAIN_ACTIONS, ...RENDERER_ACTIONS];
/** The overlay's own actions: they run while it is open. */
const OVERLAY: ReadonlySet<RunnableActionId> = new Set(["command-palette", "keyboard-shortcuts"]);
/**
 * The other actions that run while the overlay is open: in its field, they are the field's (on a
 * Mac, these keys need their menu items).
 */
const FIELD_EDITING: ReadonlySet<RunnableActionId> = new Set(["select-all", "undo", "redo"]);

/**
 * The renderer's side of the registry of actions (#77):
 * the command palette and the shortcut list in an overlay over `container`, the shortcuts the menu
 * does not run, and the availability the menu enables its items from.
 */
export function createActions(container: HTMLElement, host: ActionHost): Actions {
  const dom = container.ownerDocument;
  const view = dom.defaultView;
  /** Those there are. */
  const there: ReadonlySet<string> = new Set(host.actions.map((action) => action.id));
  /**
   * The actions whose shortcuts the renderer runs here, when the menu does not: those that may fire
   * while a text is edited (Redo's second shortcut). The canvas's keys are the editor's.
   */
  const globalKeys = host.actions.filter(
    (action) => inPalette(action) && action.scope === "global",
  );
  const mode = signal<PaletteMode | null>(null);
  const root = dom.createElement("div");
  /** The overlay's field, while it is open. */
  const field = () => root.querySelector<HTMLInputElement>(".od-palette-input");
  /** The element that had the focus before the overlay opened: actions run there. */
  let before: Element | null = null;
  let sent: string | null = null;
  let scheduled = false;
  /** Rises when what may run might have changed: the open palette draws its rows again. */
  const version = signal(0);

  function available(id: RunnableActionId): boolean {
    if (!there.has(id)) return false;
    if (OVERLAY.has(id)) return host.covered?.() !== true;
    if (mode.peek() === null) return host.available(id, dom.activeElement);
    // Only in the overlay's field: never on what is behind it.
    const input = field();
    return FIELD_EDITING.has(id) && input !== null && host.available(id, input);
  }

  /** Whether `id` may run once the palette closed, the focus back where it was. */
  function availableBehind(id: RunnableActionId): boolean {
    return there.has(id) && (OVERLAY.has(id) || host.available(id, before));
  }

  function run(id: RunnableActionId): void {
    if (!available(id)) return;
    if (id === "command-palette" || id === "keyboard-shortcuts") {
      const wanted = id === "command-palette" ? "palette" : "shortcuts";
      if (mode.peek() === wanted) close();
      else open(wanted);
      return;
    }
    host.run(id);
  }

  function open(wanted: PaletteMode): void {
    if (mode.peek() === null) before = dom.activeElement;
    mode.value = wanted;
    changed();
  }

  function close(): void {
    if (mode.peek() === null) return;
    const back = before;
    before = null;
    mode.value = null;
    // The focus goes back where it was, so an action runs where the person asked for it.
    const element = back as HTMLElement | null;
    if (element?.isConnected === true && typeof element.focus === "function") element.focus();
    else (dom.activeElement as HTMLElement | null)?.blur?.();
    changed();
  }

  function changed(): void {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      version.value++;
      const now = RUNNABLE.filter(available);
      const key = now.join(" ");
      if (key === sent) return;
      sent = key;
      host.sendAvailability(now);
    });
  }

  // While the overlay is open, nothing behind it takes a key or keeps the focus: a key that
  // reaches anything else (the window, a layers tree a rename's blur gave the focus to) is
  // dropped, and the focus goes back to the overlay's field.
  view?.addEventListener(
    "keydown",
    (event) => {
      if (mode.peek() === null || root.contains(event.target as Node | null)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      field()?.focus();
    },
    true,
  );
  dom.addEventListener(
    "focusin",
    (event) => {
      if (mode.peek() === null || root.contains(event.target as Node | null)) return;
      field()?.focus();
    },
    true,
  );

  view?.addEventListener("keydown", (event) => {
    changed();
    if (event.defaultPrevented || mode.peek() !== null) return;
    const action = actionForKey(event, host.platform, globalKeys, { accelerators: !host.menu });
    if (action === undefined) return;
    const id = action.id as RunnableActionId;
    if (!available(id)) return;
    event.preventDefault();
    run(id);
  });
  for (const type of ["focusin", "focusout", "pointerup", "keyup"] as const) {
    view?.addEventListener(type, changed, true);
  }

  root.className = "od-palette-root";
  root.style.setProperty("--od-clear", `${host.clear ?? 0}px`);
  root.setAttribute(OVERLAY_ATTRIBUTE, "");
  container.append(root);
  const draw = () => {
    const shown = mode.value;
    render(
      shown === null
        ? null
        : h(Palette, {
            key: shown,
            mode: shown,
            platform: host.platform,
            actions: host.actions,
            // What the palette may run once it closed, the focus back where it was.
            available: availableBehind,
            run: (id) => {
              // What may run changed since the rows were drawn: nothing runs, the palette stays.
              if (!availableBehind(id)) return;
              close();
              run(id);
            },
            close,
            version,
          }),
      root,
    );
  };
  mode.subscribe(draw);
  changed();

  return { run, available, mode: () => mode.peek(), close, changed, version };
}
