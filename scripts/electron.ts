// Runs Electron, installed in `packages/desktop`, on a built entry of `dist/`. `bun run install-electron`
// downloads it and runs nothing.

import { createRequire } from "node:module";
import { join } from "node:path";
import { DIST } from "./build.ts";

/** The Electron binary, whose package downloads it when it is first required, and says what stopped it. */
function requireElectron(): string {
  const require = createRequire(join(import.meta.dir, "../packages/desktop/package.json"));
  return require("electron") as string;
}

/** What to wait before each new attempt at the download: GitHub answers 503 for a while at times. */
const WAITS_MS = [5_000, 15_000, 45_000];

/** The path of the Electron binary, downloaded if it is not there: tried again, then an error that says so. */
export async function electronPath(
  load: () => string = requireElectron,
  waits: readonly number[] = WAITS_MS,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return load();
    } catch (cause) {
      const wait = waits[attempt];
      if (wait === undefined) {
        const attempts = `${attempt + 1} attempts`;
        throw new Error(
          `Electron could not be downloaded, in ${attempts}: what stopped each is above.`,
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
 * Runs `electron dist/<entry> ...args` and resolves with its exit code. On Linux with no display,
 * it runs under `xvfb-run`, on a screen of `screen` (`<width>x<height>x<depth>`) if given, else
 * xvfb's default. Never with `--no-sandbox`.
 */
export async function runElectron(
  entry: string,
  args: readonly string[],
  screen?: string,
): Promise<number> {
  let command = [await electronPath(), join(DIST, entry), ...args];
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    const size = screen === undefined ? [] : ["--server-args", `-screen 0 ${screen}`];
    command = ["xvfb-run", "--auto-servernum", ...size, ...command];
  }
  const child = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit"] });
  return child.exited;
}

if (import.meta.main) console.log(await electronPath());
