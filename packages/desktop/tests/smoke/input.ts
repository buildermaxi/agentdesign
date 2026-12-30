// Real input events for the smoke checks, each one awaited until the page has handled it.
//
// `sendInputEvent` queues an event for the renderer and returns at once, and a script run with
// `executeJavaScript` travels to the page by another way: it may run before input sent earlier.
// A check that clicked a field and then selected its text from a script could select first and
// have the press land after, putting the caret back where the pointer is (#139), or find no field
// focused at all (#98); keys typed right after a click could land before it (#107). So each
// helper here arms a listener in the page for the last DOM event its input causes, sends the
// input, and waits for that event: when it resolves, every handler of the input has run, and so
// have its default actions (focus, caret, text input).

import {
  type KeyboardInputEvent,
  Menu,
  type MenuItem,
  type MouseInputEvent,
  type WebContents,
} from "electron";

export type Modifier = "control" | "meta" | "shift" | "alt";

/** How long the page may take to handle input before the check fails, as `waitFor`'s deadline. */
const DELIVERY_MS = 10_000;

let armed = 0;

/** The DOM event each input event this module waits for makes in the page. */
const DOM_TYPES = {
  // Pointer events, not mouse ones: a `preventDefault` on `pointerdown` cancels the mouse events
  // that follow it (the opacity label's scrub does), never the pointer events.
  mouseDown: "pointerdown",
  mouseUp: "pointerup",
  mouseMove: "pointermove",
  keyDown: "keydown",
  keyUp: "keyup",
} as const;
type DomType = (typeof DOM_TYPES)[keyof typeof DOM_TYPES];

/**
 * Sends input with `send` and waits until the page has dispatched `count` more `type` events
 * (counted at the window, before any handler can stop them) and finished handling the last one.
 * `handled` is told whether the page prevented that one's default action.
 */
async function delivered(
  contents: WebContents,
  what: string,
  type: DomType,
  count: number,
  send: () => void,
  handled?: (prevented: boolean) => void,
): Promise<void> {
  if (count <= 0) {
    send();
    return;
  }
  armed += 1;
  const name = `__odSmokeInput${armed}`;
  await contents.executeJavaScript(`(() => {
  let left = ${count};
  window.${name} = new Promise((resolve) => {
    const on = (event) => {
      left -= 1;
      if (left > 0) return;
      removeEventListener("${type}", on, true);
      // After this event's own dispatch: its handlers, and those of a click it makes, are done.
      setTimeout(() => resolve(event.defaultPrevented), 0);
    };
    addEventListener("${type}", on, true);
  });
})()`);
  send();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const prevented = await Promise.race([
      contents.executeJavaScript(
        `window.${name}.then((prevented) => { delete window.${name}; return prevented; })`,
      ) as Promise<boolean>,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`Timed out waiting for the page to handle ${what}.`)),
          DELIVERY_MS,
        );
      }),
    ]);
    handled?.(prevented);
  } finally {
    clearTimeout(timer);
  }
}

function point([x, y]: readonly number[]): { x: number; y: number } {
  return { x: Math.round(x as number), y: Math.round(y as number) };
}

/** A left click at window point `at` (DIP), handled by the page when it resolves. */
export async function click(
  contents: WebContents,
  at: readonly number[],
  modifiers: Modifier[] = [],
): Promise<void> {
  const event = { ...point(at), modifiers };
  await delivered(contents, `a click at ${event.x}, ${event.y}`, "pointerup", 1, () => {
    contents.sendInputEvent({ type: "mouseMove", ...event });
    contents.sendInputEvent({ type: "mouseDown", ...event, button: "left", clickCount: 1 });
    contents.sendInputEvent({ type: "mouseUp", ...event, button: "left", clickCount: 1 });
  });
}

/** A left double click at window point `at` (DIP), handled by the page when it resolves. */
export async function doubleClick(contents: WebContents, at: readonly number[]): Promise<void> {
  const event = point(at);
  await delivered(contents, `a double click at ${event.x}, ${event.y}`, "pointerup", 2, () => {
    contents.sendInputEvent({ type: "mouseMove", ...event });
    for (const clickCount of [1, 2]) {
      contents.sendInputEvent({ type: "mouseDown", ...event, button: "left", clickCount });
      contents.sendInputEvent({ type: "mouseUp", ...event, button: "left", clickCount });
    }
  });
}

/** The item of the application menu whose shortcut is `keyCode` with `modifiers`, on a Mac. */
function macMenuItem(keyCode: string, modifiers: readonly Modifier[]): MenuItem | undefined {
  if (process.platform !== "darwin" || !modifiers.includes("meta")) return undefined;
  const pressed = [
    "CmdOrCtrl",
    ...(modifiers.includes("alt") ? ["Alt"] : []),
    ...(modifiers.includes("shift") ? ["Shift"] : []),
    keyCode,
  ].join("+");
  return Menu.getApplicationMenu()
    ?.items.flatMap((top) => top.submenu?.items ?? [])
    .find((item) => item.accelerator?.toLowerCase() === pressed.toLowerCase());
}

/**
 * Presses `keyCode` with `modifiers` as a shortcut of a Mac's menu bar, and tells whether it is
 * one. The menu bar takes its shortcuts from the system's key events, never from
 * `sendInputEvent`'s: the key goes to the page, then its item is clicked unless the page took the
 * key, as macOS does. Elsewhere Electron runs the menu from both, and this does nothing.
 */
export async function pressMacMenu(
  contents: WebContents,
  keyCode: string,
  modifiers: Modifier[],
): Promise<boolean> {
  const item = macMenuItem(keyCode, modifiers);
  if (item === undefined) return false;
  let taken = false;
  await delivered(
    contents,
    `the key ${keyCode}`,
    "keydown",
    1,
    () => {
      contents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      contents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    },
    (prevented) => {
      taken = prevented;
    },
  );
  if (taken || !item.enabled) return true;
  // macOS does these itself, on what has the focus: Electron's `click` of their items does nothing.
  if (item.role === "copy") contents.copy();
  else if (item.role === "cut") contents.cut();
  else if (item.role === "paste") contents.paste();
  else item.click();
  return true;
}

/**
 * A key pressed and released (`keyCode` as Electron names it), `times` times in a row, handled by
 * the page when it resolves.
 */
export async function key(
  contents: WebContents,
  keyCode: string,
  modifiers: Modifier[] = [],
  times = 1,
): Promise<void> {
  if (macMenuItem(keyCode, modifiers) !== undefined) {
    for (let i = 0; i < times; i++) {
      // oxlint-disable-next-line no-await-in-loop -- one press after the other
      await pressMacMenu(contents, keyCode, modifiers);
    }
    return;
  }
  await delivered(contents, `the key ${keyCode}`, "keyup", times, () => {
    for (let i = 0; i < times; i++) {
      contents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      contents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
    }
  });
}

/** Types `text` one key at a time, as a keyboard does, handled by the page when it resolves. */
export async function typeText(contents: WebContents, text: string): Promise<void> {
  const characters = Array.from(text);
  await delivered(contents, `typing ${JSON.stringify(text)}`, "keyup", characters.length, () => {
    for (const character of characters) {
      const keyCode = character === " " ? "Space" : character;
      contents.sendInputEvent({ type: "keyDown", keyCode });
      contents.sendInputEvent({ type: "char", keyCode: character });
      contents.sendInputEvent({ type: "keyUp", keyCode });
    }
  });
}

/**
 * Sends `events` in order and waits until the page has handled the last one: for a sequence the
 * helpers above do not cover (a press held over several moves, a drag cancelled with a key). The
 * last event must be a press, a release, a move or a key; a move only when it is the one move of
 * `events` (Chromium may merge moves sent together into one) and goes somewhere else than the
 * pointer is (one that goes nowhere may make no event). A first move before a press goes with it.
 */
export async function sendEvents(
  contents: WebContents,
  events: (MouseInputEvent | KeyboardInputEvent)[],
): Promise<void> {
  const last = events.at(-1)?.type;
  if (last === undefined) return;
  if (!Object.hasOwn(DOM_TYPES, last)) throw new Error(`send cannot wait for a ${last} event.`);
  const type = DOM_TYPES[last as keyof typeof DOM_TYPES];
  const count = events.filter((event) => event.type === last).length;
  if (last === "mouseMove" && count > 1) throw new Error("send waits for one move only.");
  await delivered(
    contents,
    `${events.length} input events ending with ${last}`,
    type,
    count,
    () => {
      for (const event of events) contents.sendInputEvent(event);
    },
  );
}

/** Enter as a keyboard sends it, its character too: that is what presses a button or sends a form. */
export function enter(contents: WebContents): Promise<void> {
  const keyCode = "Return";
  return sendEvents(contents, [
    { type: "keyDown", keyCode },
    { type: "char", keyCode },
    { type: "keyUp", keyCode },
  ]);
}
