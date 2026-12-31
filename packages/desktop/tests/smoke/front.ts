// Keeps the app's window in front while the checks run, on a machine a person is using (#177).
//
// Chromium stops painting a page nobody can see, refuses it the installed fonts, and gives input to
// the window that has the focus: a check run on a covered window fails far from the cause (a pixel,
// a size, a wait). So each check starts with the window brought back to front, and one that fails
// after the window went away says it did.

import { app, type BrowserWindow } from "electron";
import type { FrontState } from "../../../../scripts/smoke-report.ts";
import type { RunningApp } from "../driver.ts";
import { processesLately, watchProcesses } from "./processes.ts";

/** How long the window may take to show before the run ends: nothing could be checked. */
const SHOW_MS = 10_000;
/** How long it may take to get the focus. Some window managers refuse it: the check runs. */
const FOCUS_MS = 1_000;
/** How long the page may take to say whether it is visible: a hung one never does. */
const ANSWER_MS = 1_000;
const POLL_MS = 50;

/** The app the checks run on, once `keepInFront` was given it. */
let watched: RunningApp | undefined;
/**
 * Whether the window ever had the focus, once it asked. While it is `false`, the window manager
 * refuses it: it is not waited for again, and no failure is put down to it.
 */
let focusGiven: boolean | undefined;

/**
 * Before the app is ready: pages go on painting with another window over theirs, as they would in
 * front. Chromium has the switch for tests. A window hidden or minimized still stops.
 */
export function paintWhenCovered(): void {
  app.commandLine.appendSwitch("disable-backgrounding-occluded-windows");
}

/** From now on, `broughtToFront` and `watchFront` are about the window of `running`. */
export function keepInFront(running: RunningApp): void {
  watched = running;
  focusGiven = undefined;
  watchProcesses();
}

/** Whether the window manager refuses the window the focus. */
export function focusRefused(): boolean {
  return focusGiven === false;
}

/** Where the window is now, for the report of a failure: `undefined` once it closed. */
export function frontState(): FrontState | undefined {
  const window = openWindow();
  if (window === undefined) return undefined;
  const visible = window.isVisible() && !window.isMinimized();
  return { visible, focused: window.isFocused(), focusRefused: focusRefused() };
}

/** The window watched, or `undefined` once it closed (the last check of a run closes it). */
function openWindow(): BrowserWindow | undefined {
  return watched === undefined || watched.window.isDestroyed() ? undefined : watched.window;
}

/**
 * Whether the page the window shows is visible to Chromium. One that does not answer (`silent`) is not,
 * or not yet: the page may go while it is asked (a file the app opens as it starts, a tab that closes).
 */
async function pageState(running: RunningApp): Promise<"visible" | "hidden" | "silent"> {
  const { page } = running;
  if (page.isDestroyed()) return "silent";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      page
        .executeJavaScript(`document.visibilityState`)
        .then((state: unknown) => (state === "visible" ? "visible" : "hidden"))
        .catch(() => "silent" as const),
      new Promise<"silent">((resolve) => {
        timer = setTimeout(() => resolve("silent"), ANSWER_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Polls `probe` until it holds, or until `deadline`. Whether it held. */
async function holds(probe: () => boolean | Promise<boolean>, deadline: number): Promise<boolean> {
  if (await probe()) return true;
  if (Date.now() > deadline) return false;
  await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  return holds(probe, deadline);
}

/**
 * Shows the window, in front and with the focus, unless it already is. Throws when its page stays
 * hidden (a locked screen, say), or does not answer: every check would fail, for that alone.
 */
export async function broughtToFront(showMs = SHOW_MS): Promise<void> {
  const window = openWindow();
  const running = watched;
  if (window === undefined || running === undefined) return;
  if (!window.isFocused() || !window.isVisible() || window.isMinimized()) {
    if (window.isMinimized()) window.restore();
    window.show();
    window.moveTop();
    app.focus({ steal: true });
    window.focus();
    if (focusGiven !== false) {
      // Asked for again each time: X11 drops what is asked for a window it has not put on the screen yet.
      const isFocused = () => {
        if (window.isDestroyed() || window.isFocused()) return true;
        window.focus();
        return false;
      };
      await holds(isFocused, Date.now() + FOCUS_MS);
    }
    if (window.isDestroyed()) return;
  }
  focusGiven = focusGiven === true || window.isFocused();
  let state: Awaited<ReturnType<typeof pageState>> = "silent";
  const isVisible = async () => (state = await pageState(running)) === "visible";
  if (await holds(isVisible, Date.now() + showMs)) return;
  if (state === "silent") {
    throw new Error(
      `The page of the smoke test's window did not answer for ${showMs / 1000} s: nothing can be ` +
        `checked. What the app's processes did meanwhile says whether the machine gave them no ` +
        `time to run:\n${processesLately().join("\n")}`,
    );
  }
  throw new Error(
    `The smoke test's window does not show: nothing can be checked. Is the screen locked, or ` +
      `asleep? Run it again with the window left in front, or on a display of its own.`,
  );
}

/**
 * Watches the window while a check runs. `end` stops, and tells what took the window away from
 * the check, for the message of its failure: `undefined` when nothing did.
 */
export function watchFront(): { end(): string | undefined } {
  const window = openWindow();
  if (window === undefined) return { end: () => undefined };
  let lost = !focusRefused() && !window.isFocused();
  let hidden = false;
  const onLost = () => {
    lost = !focusRefused();
  };
  const onHidden = () => {
    hidden = true;
  };
  window.on("blur", onLost);
  window.on("hide", onHidden);
  window.on("minimize", onHidden);
  return {
    end() {
      window.off("blur", onLost);
      window.off("hide", onHidden);
      window.off("minimize", onHidden);
      // Closed by the check itself: it was not taken away.
      if (window.isDestroyed()) return undefined;
      if (!hidden && !window.isVisible()) hidden = true;
      if (!hidden && !lost) return undefined;
      return (
        `The smoke test's window ${hidden ? "was hidden or covered" : "lost the focus"} while ` +
        `this check ran, which may be all that failed it. Run it again with the window left in ` +
        `front, or on a display of its own.`
      );
    },
  };
}
