import type { WebContents } from "electron";

/**
 * Kills the process of a page from outside. Not `forcefullyCrashRenderer`: that asks the page to crash
 * itself, and one that hung, or was hidden, on a CI runner stayed alive long after.
 */
export function killRenderer(page: Pick<WebContents, "getOSProcessId">): void {
  const pid = page.getOSProcessId();
  // Electron says 0 for a page that crashed, and a signal to 0 goes to the whole group of the caller.
  if (pid <= 0) throw new Error("cannot kill the renderer of the page: it is already gone");
  process.kill(pid, "SIGKILL");
}
