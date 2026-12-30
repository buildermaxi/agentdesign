// The smoke test's own guard (`front.ts`): a failure that a covered or hidden window may explain
// says so, and the next check has the window back in front.

import { BrowserWindow } from "electron";
import type { RunningApp } from "../driver.ts";
import { broughtToFront, focusRefused } from "./front.ts";
import { assert, assertEqual, check, failureOf, waitFor } from "./harness.ts";
import { NEXT_FRAMES } from "./scripts.ts";

const WRONG_PIXEL = "a wrong pixel";

const failing = async () => {
  throw new Error(WRONG_PIXEL);
};

/** Opens a window over the app's, as a person at the machine would, and gives it the focus. */
function cover({ window }: RunningApp): BrowserWindow {
  const { x, y, width, height } = window.getBounds();
  const over = new BrowserWindow({ x, y, width, height, backgroundColor: "#000000" });
  over.focus();
  return over;
}

/** Runs a check that fails after `takeAway`, and tells its failure. */
async function failureAfter(takeAway: () => Promise<void>): Promise<string> {
  const failure = await failureOf(async () => {
    await takeAway();
    await failing();
  });
  assert(failure?.includes(WRONG_PIXEL) === true, "the check's own failure is not told", failure);
  return failure;
}

export async function frontChecks(running: RunningApp): Promise<void> {
  const { window } = running;

  await check("a check that fails in front says nothing of the window", async () => {
    const failure = await failureOf(failing);
    assertEqual(failure?.startsWith(`Error: ${WRONG_PIXEL}`), true, "the failure");
  });

  await check("a covered window goes on painting, and a failure under it says so", async () => {
    let over: BrowserWindow | undefined;
    try {
      const failure = await failureAfter(async () => {
        over = cover(running);
        await waitFor("the app's window to lose the focus", async () =>
          window.isFocused() ? undefined : true,
        );
        // Long enough for Chromium to see the window covered, were it to stop painting it.
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await running.page.executeJavaScript(NEXT_FRAMES);
      });
      // Where the window never gets the focus, nothing tells that another took its place.
      if (focusRefused()) return;
      assert(/^The smoke test's window (lost the focus|was hidden)/.test(failure), "the failure", {
        failure,
      });
      // As before the next check, the window covering it still there.
      await broughtToFront();
      assert(window.isFocused(), "the window is not back in front");
    } finally {
      over?.destroy();
    }
  });

  await check(
    "a failure under a hidden window says so, and the window is shown again",
    async () => {
      const failure = await failureAfter(async () => {
        window.hide();
        await waitFor("the window to hide", async () => (window.isVisible() ? undefined : true));
      });
      assert(failure.startsWith("The smoke test's window was hidden"), "the failure", { failure });
      await broughtToFront();
      assert(window.isVisible(), "the window is not shown again");
      assert(focusRefused() || window.isFocused(), "the window has not the focus again");
    },
  );

  await check(
    "a page whose process does not run is told apart from a hidden one, with what it did",
    async () => {
      const pid = running.page.getOSProcessId();
      process.kill(pid, "SIGSTOP");
      try {
        const failure = await broughtToFront(500).then(
          () => "none",
          (error: Error) => error.message,
        );
        assert(failure.includes("did not answer for 0.5 s"), "the failure", { failure });
        const line = failure.split("\n").find((each) => each.includes(`(${pid})`));
        assert(line?.includes(" of CPU") === true, "the process is not told", { failure });
        const stopped = process.platform !== "linux" || line.includes("state T");
        assert(stopped, "its state is not told", { line });
      } finally {
        process.kill(pid, "SIGCONT");
      }
      await broughtToFront();
    },
  );
}
