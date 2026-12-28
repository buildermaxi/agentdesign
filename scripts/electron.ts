// Runs Electron, installed in `packages/desktop`, on a built entry of `dist/`.

import { createRequire } from "node:module";
import { join } from "node:path";
import { DIST } from "./build.ts";

/** The Electron binary. Requiring `electron` downloads it on first use. */
function electronPath(): string {
  const require = createRequire(join(import.meta.dir, "../packages/desktop/package.json"));
  return require("electron") as string;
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
  let command = [electronPath(), join(DIST, entry), ...args];
  if (process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    const size = screen === undefined ? [] : ["--server-args", `-screen 0 ${screen}`];
    command = ["xvfb-run", "--auto-servernum", ...size, ...command];
  }
  const child = Bun.spawn(command, { stdio: ["inherit", "inherit", "inherit"] });
  return child.exited;
}
