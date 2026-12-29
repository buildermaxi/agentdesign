// Runs Electron, installed in `packages/desktop`, on a built entry of `dist/`. `bun run install-electron`
// downloads it and runs nothing.

import { createRequire } from "node:module";
import { join } from "node:path";
import { DIST } from "./build.ts";

/**
 * Gives the Electron binary, whose package downloads it when it is first required, and says what stopped it.
 * Throws at once when the package is not there: `bun install` brings it, and no new attempt would.
 */
function electronLoader(): () => string {
  const require = createRequire(join(import.meta.dir, "../packages/desktop/package.json"));
  require.resolve("electron");
  return () => require("electron") as string;
}

/** What to wait before each new attempt at the download: GitHub answers 503 for a while at times. */
const WAITS_MS = [5_000, 15_000, 45_000];

/** The path of the Electron binary, downloaded if it is not there: tried again, then an error that says so. */
export async function electronPath(
  load: () => string = electronLoader(),
  waits: readonly number[] = WAITS_MS,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return load();
    } catch (cause) {
      const wait = waits[attempt];
      if (wait === undefined) {
        const last = cause instanceof Error ? cause.message : String(cause);
        throw new Error(
          `Electron could not be downloaded, in ${attempt + 1} attempts, whose output is above. The last: ${last}`,
          { cause },
        );
      }
      console.error(`Electron could not be downloaded: trying again in ${wait / 1000} s.`);
      // oxlint-disable-next-line no-await-in-loop -- one attempt after the other
      await Bun.sleep(wait);
    }
  }
}

/**
 * The command that is `electron ...args`. On Linux with no display, it runs under `xvfb-run`, on a screen
 * of `screen` (`<width>x<height>x<depth>`) if given, else xvfb's default. Never with `--no-sandbox`.
 */
export async function electronCommand(args: readonly string[], screen?: string): Promise<string[]> {
  const command = [await electronPath(), ...args];
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    const size = screen === undefined ? [] : ["--server-args", `-screen 0 ${screen}`];
    return ["xvfb-run", "--auto-servernum", ...size, ...command];
  }
  return command;
}

/** Runs `electron dist/<entry> ...args` (`electronCommand`) and resolves with its exit code. */
export async function runElectron(
  entry: string,
  args: readonly string[],
  screen?: string,
): Promise<number> {
  const command = await electronCommand([join(DIST, entry), ...args], screen);
  const child = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit"] });
  return child.exited;
}

if (import.meta.main) console.log(await electronPath());
